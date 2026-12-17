# Guitar isolation (beta): model notice

The "Isolate guitar (beta)" switch uses **guitar-sep-v1-pilot** (`dist/models/guitar-sep-v1-pilot.fp32.onnx`),
a guitar separator trained for Guitar Ear.

- Release, model card and checksums: https://github.com/WasanthaK/guitar-ear-training/releases/tag/sep-v1-pilot
- **Model weights © WasanthaK, licensed CC BY-NC 4.0** (https://creativecommons.org/licenses/by-nc/4.0/):
  free for non-commercial use with credit to "Guitar Ear (WasanthaK)". Commercial use needs permission.

The model was trained only on these datasets, all licensed CC BY 4.0:

- Slakh2100-redux: Manilow, Wichern, Seetharaman, Le Roux (2019), https://zenodo.org/records/4599666
- GuitarSet (players 00–04): Xi, Bittner, Pauwels, Ye, Bello (2018), https://zenodo.org/records/3371780
- Guitar-TECHS (2025), https://zenodo.org/records/14963133
- NSynth: Engel et al. (2017), https://magenta.tensorflow.org/datasets/nsynth
