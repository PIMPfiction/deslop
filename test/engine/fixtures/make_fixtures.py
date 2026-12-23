"""Regenerates the engine test fixtures from the reference implementations (needs torch, safetensors, gguf-py).

  python make_fixtures.py <llama.cpp checkout> <folder with DualDet detector.py> <qwen3.5 config.json>

- toy_adapter.safetensors / toy_meta.json: a tiny DualDet-style LoRA (Qwen3.5 layout, 2 key heads, 4 value heads).
- toy_expected.gguf: that adapter converted by llama.cpp's own convert_lora_to_gguf.py (the gold output).
- toy_base.gguf / toy_base_fused.gguf: header-only stand-ins for the base model (separate vs fused QKV/gate tensors).
- heads16.safetensors / heads16.json: pool + heads weights at width 16, hidden states, and the outputs of
  DualDet's own PyTorch _Pool/_Head modules.
"""
import json, os, re, subprocess, sys, tempfile
import numpy as np, torch
from safetensors.torch import save_file
import gguf

llama, dualdet, real_config = sys.argv[1:4]
here = os.path.dirname(os.path.abspath(__file__))
torch.manual_seed(1234)

# ---- Toy LoRA through the official converter ----
H, NK, NV, HD, R = 8, 2, 4, 3, 2
shapes = {
    'linear_attn.in_proj_qkv': 2 * NK * HD + NV * HD, 'linear_attn.in_proj_z': NV * HD,
    'linear_attn.in_proj_a': NV, 'linear_attn.in_proj_b': NV, 'linear_attn.out_proj': H,
    'self_attn.q_proj': 16, 'self_attn.k_proj': 4, 'self_attn.v_proj': 4, 'self_attn.o_proj': H,
    'mlp.gate_proj': 12, 'mlp.up_proj': 12, 'mlp.down_proj': H,
}
inputs = {'linear_attn.out_proj': NV * HD, 'self_attn.o_proj': 8, 'mlp.down_proj': 12}
layers = {0: [m for m in shapes if not m.startswith('self_attn')], 3: [m for m in shapes if not m.startswith('linear_attn')]}
dualdet_t, peft_t = {}, {}
for layer, modules in layers.items():
    for m in modules:
        a = torch.randn(R, inputs.get(m, H))
        b = torch.randn(shapes[m], R)
        for k, v in (('A', a), ('B', b)):
            dualdet_t[f'body.layers.{layer}.{m}.lora_{k}.default.weight'] = v
            peft_t[f'base_model.model.model.language_model.layers.{layer}.{m}.lora_{k}.weight'] = v
save_file(dualdet_t, f'{here}/toy_adapter.safetensors')
json.dump({'rank': R, 'lora_alpha': 4}, open(f'{here}/toy_meta.json', 'w'))

with tempfile.TemporaryDirectory() as tmp:
    cfg = json.load(open(real_config))
    cfg['text_config'].update(hidden_size=H, num_hidden_layers=4, intermediate_size=12, num_attention_heads=2, num_key_value_heads=1,
        head_dim=4, linear_num_key_heads=NK, linear_num_value_heads=NV, linear_key_head_dim=HD, linear_value_head_dim=HD,
        layer_types=['linear_attention'] * 3 + ['full_attention'], vocab_size=16)
    os.makedirs(f'{tmp}/base'); os.makedirs(f'{tmp}/peft')
    json.dump(cfg, open(f'{tmp}/base/config.json', 'w'))
    save_file(peft_t, f'{tmp}/peft/adapter_model.safetensors')
    json.dump({'base_model_name_or_path': 'toy', 'peft_type': 'LORA', 'r': R, 'lora_alpha': 4,
               'target_modules': sorted({m.split('.')[-1] for m in shapes})}, open(f'{tmp}/peft/adapter_config.json', 'w'))
    subprocess.run([sys.executable, f'{llama}/convert_lora_to_gguf.py', '--base', f'{tmp}/base', '--outtype', 'f32',
                    '--outfile', f'{here}/toy_expected.gguf', f'{tmp}/peft'], check=True)

def base_gguf(path, fused):
    w = gguf.GGUFWriter(path, 'qwen35')
    w.add_uint32('qwen35.ssm.group_count', NK); w.add_uint32('qwen35.ssm.time_step_rank', NV); w.add_uint32('qwen35.ssm.state_size', HD)
    names = {'attn_qkv_gate'} if fused else {'attn_qkv', 'attn_gate'}
    names |= {'ssm_alpha', 'ssm_beta', 'ssm_out', 'ffn_gate', 'ffn_up', 'ffn_down'}
    for n in sorted(names): w.add_tensor(f'blk.0.{n}.weight', np.zeros(1, dtype=np.float32))
    for n in ('attn_q', 'attn_k', 'attn_v', 'attn_output', 'ffn_gate', 'ffn_up', 'ffn_down'): w.add_tensor(f'blk.3.{n}.weight', np.zeros(1, dtype=np.float32))
    w.write_header_to_file(); w.write_kv_data_to_file(); w.write_tensors_to_file(); w.close()
base_gguf(f'{here}/toy_base.gguf', False)
base_gguf(f'{here}/toy_base_fused.gguf', True)

# ---- Pool + heads golden outputs from the PyTorch modules ----
sys.path.insert(0, dualdet)
from detector import DualDetV3Engine
W, N = 16, 7
pool, gz, pg, orig = DualDetV3Engine._build_heads(W, torch.nn)
mods = {'pool': pool, 'head_gz5': gz, 'head_pg41': pg, 'head_origin': orig}
with torch.no_grad():
    for mod in mods.values():
        for p in mod.parameters(): p.add_(torch.randn_like(p) * 0.2)
    h = torch.randn(1, N, W) * 2
    feat = pool(h.float(), torch.tensor([N]))
    out = {name: m(feat).float().reshape(-1).tolist() for name, m in mods.items() if name != 'pool'}
save_file({f'{name}.{k}': v.contiguous() for name, m in mods.items() for k, v in m.state_dict().items()}, f'{here}/heads16.safetensors')
json.dump({'width': W, 'tokens': N, 'hidden': h.reshape(-1).tolist(), 'gz5': out['head_gz5'][0], 'pg41': out['head_pg41'][0], 'origin': out['head_origin']},
          open(f'{here}/heads16.json', 'w'))
