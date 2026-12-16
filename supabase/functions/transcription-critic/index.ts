import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

function getPublishableKey() {
  const modern = Deno.env.get('SUPABASE_PUBLISHABLE_KEYS');
  if (modern) return JSON.parse(modern).default;
  return Deno.env.get('SUPABASE_ANON_KEY') || '';
}

const MAX_CAPTURE_SECONDS = 120;

const schema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'scope','overall_assessment','guitar_plausibility','likely_non_guitar_contamination',
    'over_transcription','chord_plausibility','fingering_continuity','rhythm_plausibility',
    'confidence_in_assessment','primary_failure_mode','summary','suspicious_sections'
  ],
  properties: {
    scope: { type: 'string', enum: ['symbolic_only'] },
    overall_assessment: { type: 'string', enum: ['promising','mixed','poor'] },
    guitar_plausibility: { type: 'integer', minimum: 0, maximum: 100 },
    likely_non_guitar_contamination: { type: 'string', enum: ['low','medium','high'] },
    over_transcription: { type: 'string', enum: ['low','medium','high'] },
    chord_plausibility: { type: 'integer', minimum: 0, maximum: 100 },
    fingering_continuity: { type: 'integer', minimum: 0, maximum: 100 },
    rhythm_plausibility: { type: 'integer', minimum: 0, maximum: 100 },
    confidence_in_assessment: { type: 'integer', minimum: 0, maximum: 100 },
    primary_failure_mode: {
      type: 'string',
      enum: ['instrument_attribution','over_transcription','chord_grouping','fingering','rhythm','insufficient_evidence']
    },
    summary: { type: 'string', maxLength: 700 },
    suspicious_sections: {
      type: 'array', maxItems: 6,
      items: {
        type: 'object', additionalProperties: false,
        required: ['start','end','severity','reason'],
        properties: {
          start: { type: 'number', minimum: 0, maximum: MAX_CAPTURE_SECONDS },
          end: { type: 'number', minimum: 0, maximum: MAX_CAPTURE_SECONDS },
          severity: { type: 'string', enum: ['low','medium','high'] },
          reason: { type: 'string', maxLength: 220 }
        }
      }
    }
  }
};

const instructions = `You are a diagnostic critic for automatic guitar transcription. You receive ONLY symbolic note events and summary metrics, not the original audio. Never claim the transcription matches or does not match the recording. Evaluate whether the symbolic output looks like a plausible guitar performance and whether it shows signs of generic polyphonic pitch detection being misattributed to guitar. Look for excessive density, implausible simultaneous-note patterns, repeated chromatic clutter, short-note bursts, abrupt hand-position jumps, suspiciously melody-like single-note streams mixed with dense chords, and confidence patterns that may indicate non-guitar contamination. Treat confidence as pitch evidence, not proof of instrument identity. Be conservative: if evidence is insufficient, say so via confidence_in_assessment and primary_failure_mode. Suspicious section times are relative to the captured sample. Never report a suspicious section whose start or end exceeds the supplied duration_seconds.`;

function normalizeCritic(critic: any, duration: number) {
  const normalized = { ...critic };
  normalized.suspicious_sections = Array.isArray(critic?.suspicious_sections)
    ? critic.suspicious_sections
        .map((section: any) => {
          const start = Math.max(0, Math.min(duration, Number(section?.start || 0)));
          const end = Math.max(start, Math.min(duration, Number(section?.end || start)));
          return { ...section, start, end };
        })
        .filter((section: any) => section.end > section.start)
        .slice(0, 6)
    : [];
  return normalized;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  try {
    const contentLength = Number(req.headers.get('content-length') || '0');
    if (contentLength > 120000) return json({ error: 'Payload too large' }, 413);
    const apikey = req.headers.get('apikey') || '';
    if (!apikey || apikey !== getPublishableKey()) return json({ error: 'Invalid client key' }, 401);

    const body = await req.json();
    if (body?.source !== 'chrome-extension-browser') return json({ error: 'Invalid source' }, 400);
    if (body?.instrument !== 'guitar') return json({ error: 'Guitar critic only' }, 400);
    const duration = Number(body?.duration_seconds || 0);
    if (!(duration >= 5 && duration <= MAX_CAPTURE_SECONDS)) return json({ error: `Invalid duration; expected 5-${MAX_CAPTURE_SECONDS} seconds` }, 400);
    const notes = Array.isArray(body?.notes) ? body.notes : [];
    if (!notes.length || notes.length > 400) return json({ error: 'Note trace must contain 1-400 events' }, 400);

    const key = Deno.env.get('OPENAI_API_KEY');
    if (!key) throw new Error('OPENAI_API_KEY is not configured');
    const model = Deno.env.get('OPENAI_CRITIC_MODEL') || Deno.env.get('OPENAI_MODEL') || 'gpt-5.6-luna';

    const payload = {
      title: String(body.title || '').slice(0, 180),
      duration_seconds: duration,
      engine: String(body.engine || '').slice(0, 80),
      summary: body.summary || {},
      notes
    };

    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        instructions,
        input: `Analyze this guitar transcription JSON:\n${JSON.stringify(payload)}`,
        text: { format: { type: 'json_schema', name: 'transcription_critic', strict: true, schema } },
        store: false
      })
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data?.error?.message || 'OpenAI critic request failed');
    const text = data.output_text || (data.output || [])
      .flatMap((item: any) => item.content || [])
      .filter((part: any) => part.type === 'output_text' || typeof part.text === 'string')
      .map((part: any) => part.text)
      .join('\n');
    if (!text) throw new Error('OpenAI returned no critic output');

    return json({ critic: normalizeCritic(JSON.parse(text), duration), model });
  } catch (error) {
    console.error(error);
    return json({ error: error instanceof Error ? error.message : 'Unexpected error' }, 500);
  }
});
