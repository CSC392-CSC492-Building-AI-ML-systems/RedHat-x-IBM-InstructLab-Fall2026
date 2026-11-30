#!/usr/bin/env python3
"""Merge a LoRA adapter into its base model by editing copies of the base model's own files.

    python merge_lora.py --base <base model folder> --adapter <adapter folder> --out <new folder>

Every file of the base model is copied unchanged, then each weight the adapter trained is
rewritten in place as W + (lora_alpha / r) * B @ A. Tensor names, order, shapes, dtypes and the
split into shard files stay exactly as in the base model, so anything that loads the base model
(vLLM included) loads the merged one the same way.

Why not transformers' merge_and_unload + save_pretrained: with transformers 5.5 that saved
Qwen3.8-27B's weights as model.language_model.language_model.language_model.layers.* and dropped
the mtp.* tensors, which vLLM cannot load.

Only needs NumPy (safetensors files are read and written directly). Standard LoRA only: DoRA and
adapters that train embeddings or whole modules are refused.
"""
import argparse
import json
import math
import os
import re
import shutil
import struct
import sys
import time

import numpy as np

DTYPES = {'BF16': np.uint16, 'F16': np.float16, 'F32': np.float32}


def log(*a):
    print(time.strftime('%H:%M:%S'), *a, flush=True)


def read_header(path):
    with open(path, 'rb') as f:
        n = struct.unpack('<Q', f.read(8))[0]
        header = json.loads(f.read(n))
    return header, 8 + n


def to_f32(raw, dtype):
    if dtype == 'BF16':
        return (raw.astype(np.uint32) << 16).view(np.float32)
    return raw.astype(np.float32)


def from_f32(x, dtype):
    """float32 -> dtype, rounding to nearest even like torch's .to(torch.bfloat16)."""
    if dtype == 'BF16':
        u = np.ascontiguousarray(x, dtype=np.float32).view(np.uint32)
        rounded = ((u + (((u >> 16) & 1) + 0x7FFF)) >> 16).astype(np.uint16)
        nan = np.isnan(x)
        if nan.any():
            rounded[nan] = ((u[nan] >> 16) | 0x0040).astype(np.uint16)
        return rounded
    return x.astype(DTYPES[dtype])


def read_tensor(path, data_start, spec):
    dtype = spec['dtype']
    if dtype not in DTYPES:
        raise SystemExit(f'unsupported dtype {dtype} in {path}')
    begin, end = spec['data_offsets']
    count = int(np.prod(spec['shape'])) if spec['shape'] else 1
    raw = np.fromfile(path, dtype=DTYPES[dtype], count=count, offset=data_start + begin)
    if raw.nbytes != end - begin:
        raise SystemExit(f'{path}: tensor size does not match its header')
    return raw.reshape(spec['shape'])


def adapter_modules(adapter_dir, base_keys):
    cfg = json.load(open(os.path.join(adapter_dir, 'adapter_config.json')))
    if cfg.get('use_dora'):
        raise SystemExit('This adapter uses DoRA, which this script does not merge.')
    if cfg.get('modules_to_save'):
        raise SystemExit(f"This adapter also trains whole modules ({cfg['modules_to_save']}), which this script does not merge.")
    r, alpha = int(cfg['r']), float(cfg['lora_alpha'])
    scale = alpha / math.sqrt(r) if cfg.get('use_rslora') else alpha / r
    transpose = bool(cfg.get('fan_in_fan_out'))

    path = os.path.join(adapter_dir, 'adapter_model.safetensors')
    header, start = read_header(path)
    pairs = {}
    for k in header:
        if k == '__metadata__':
            continue
        m = re.match(r'^(?:base_model\.model\.)?(.+)\.lora_(A|B)(?:\.[A-Za-z0-9_]+)?\.weight$', k)
        if not m:
            raise SystemExit(f'Unexpected tensor in the adapter: {k} (only LoRA A/B weights are supported)')
        pairs.setdefault(m.group(1), {})[m.group(2)] = k

    modules, unmatched = {}, []
    for module, ab in sorted(pairs.items()):
        if set(ab) != {'A', 'B'}:
            raise SystemExit(f'{module} has only lora_{"".join(ab)}')
        target = next((c for c in (f'{module}.weight', f'model.{module}.weight', f'{module.removeprefix("model.")}.weight') if c in base_keys), None)
        if target is None:
            unmatched.append(module)
        else:
            modules[target] = (ab['A'], ab['B'])
    if unmatched:
        raise SystemExit(f'{len(unmatched)} adapter modules have no weight in the base model, e.g. {unmatched[:3]}')
    return modules, (path, header, start), scale, transpose, r, alpha


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--base', required=True)
    ap.add_argument('--adapter', required=True)
    ap.add_argument('--out', required=True)
    args = ap.parse_args()

    index_path = os.path.join(args.base, 'model.safetensors.index.json')
    if os.path.exists(index_path):
        weight_map = json.load(open(index_path))['weight_map']
    elif os.path.exists(os.path.join(args.base, 'model.safetensors')):
        weight_map = {k: 'model.safetensors' for k in read_header(os.path.join(args.base, 'model.safetensors'))[0] if k != '__metadata__'}
    else:
        raise SystemExit(f'{args.base} has no model.safetensors.index.json or model.safetensors')

    if os.path.isdir(args.out) and any(f.endswith('.safetensors') or f == 'config.json' for f in os.listdir(args.out)):
        raise SystemExit(f'{args.out} already holds a model. Move it away or pick another folder.')
    os.makedirs(args.out, exist_ok=True)

    modules, (apath, aheader, astart), scale, transpose, r, alpha = adapter_modules(args.adapter, weight_map)
    log(f'Adapter: {len(modules)} LoRA layers, r={r}, alpha={alpha:g}, scale={scale:g}')
    trained = sum(1 for _, b in modules.values() if np.any(read_tensor(apath, astart, aheader[b])))
    log(f'{trained} of {len(modules)} LoRA layers carry trained weights')
    if trained == 0:
        raise SystemExit('The adapter has no trained weights (every lora_B is zero). Nothing to merge.')

    log(f'Copying the base model from {args.base}')
    for name in sorted(os.listdir(args.base)):
        src = os.path.join(args.base, name)
        if os.path.isfile(src):
            shutil.copyfile(src, os.path.join(args.out, name))
        elif not name.startswith('.'):
            log(f'  skipping folder {name}/')

    by_shard = {}
    for key in modules:
        by_shard.setdefault(weight_map[key], []).append(key)
    done, changes = 0, []
    for shard in sorted(by_shard):
        out_path = os.path.join(args.out, shard)
        header, start = read_header(out_path)
        with open(out_path, 'r+b') as f:
            for key in by_shard[shard]:
                spec = header[key]
                w = to_f32(read_tensor(out_path, start, spec), spec['dtype'])
                a_key, b_key = modules[key]
                a = to_f32(read_tensor(apath, astart, aheader[a_key]), aheader[a_key]['dtype'])
                b = to_f32(read_tensor(apath, astart, aheader[b_key]), aheader[b_key]['dtype'])
                delta = (b @ a) * np.float32(scale)
                if transpose:
                    delta = delta.T
                if delta.shape != w.shape:
                    raise SystemExit(f'{key}: base weight is {w.shape} but the LoRA update is {delta.shape}')
                merged = from_f32(w + delta, spec['dtype'])
                if merged.nbytes != spec['data_offsets'][1] - spec['data_offsets'][0]:
                    raise SystemExit(f'{key}: merged size differs from the original')
                f.seek(start + spec['data_offsets'][0])
                f.write(merged.tobytes())
                norm = float(np.linalg.norm(w))
                changes.append(float(np.linalg.norm(delta)) / norm if norm else 0.0)
                done += 1
        log(f'{shard}: merged {len(by_shard[shard])} layers ({done}/{len(modules)})')

    for shard in sorted(set(weight_map.values())):
        if read_header(os.path.join(args.base, shard))[0] != read_header(os.path.join(args.out, shard))[0]:
            raise SystemExit(f'{shard}: header changed, which should never happen')
    log(f'Done: {done} weights merged into {args.out}; names and files are identical to the base model.')
    log(f'Relative change per weight ||BA||/||W||: median {np.median(changes):.2e}, max {max(changes):.2e}')


if __name__ == '__main__':
    sys.exit(main())
