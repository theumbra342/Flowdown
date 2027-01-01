"""Rebuild official FP16-weight ONNX models. Requires torch, onnx, onnxconverter-common.
Usage: python export_models.py INPUT_DIRECTORY OUTPUT_DIRECTORY
INPUT contains the three official .pth checkpoints and rrdbnet_arch.py/srvgg_arch.py.
Architectures: https://github.com/XPixelGroup/BasicSR and https://github.com/xinntao/Real-ESRGAN.
All checkpoint weights are loaded strictly; no training or invented weights.
"""
import hashlib,json,pathlib,sys,torch,onnx
from torch import nn
from onnxconverter_common import float16
source=pathlib.Path(sys.argv[1]);out=pathlib.Path(sys.argv[2]);out.mkdir(parents=True,exist_ok=True)
pins=json.loads(pathlib.Path(__file__).with_name('SOURCES.json').read_text())
for name,spec in pins.items():
    if hashlib.sha256((source/name).read_bytes()).hexdigest()!=spec['sha256']:raise ValueError('Source / checkpoint hash mismatch: '+name)
torch.set_num_threads(2)
def load_arch(name):
 text=(source/name).read_text();text=text.replace('from basicsr.utils.registry import ARCH_REGISTRY','').replace('from .arch_util import default_init_weights, make_layer, pixel_unshuffle','').replace('@ARCH_REGISTRY.register()','')
 scope={'default_init_weights':lambda *a,**k:None,'make_layer':lambda cls,count,**kw:nn.Sequential(*(cls(**kw) for _ in range(count))),'pixel_unshuffle':lambda x,scale:torch.nn.functional.pixel_unshuffle(x,scale)}
 exec(compile(text,str(source/name),'exec'),scope);return scope
rrdb=load_arch('rrdbnet_arch.py')['RRDBNet'];srvgg=load_arch('srvgg_arch.py')['SRVGGNetCompact']
models=[('general2','RealESRGAN_x2plus.pth',rrdb(num_in_ch=3,num_out_ch=3,num_feat=64,num_block=23,num_grow_ch=32,scale=2)),('general4','RealESRGAN_x4plus.pth',rrdb(num_in_ch=3,num_out_ch=3,num_feat=64,num_block=23,num_grow_ch=32,scale=4)),('fast4','realesr-general-x4v3.pth',srvgg(num_in_ch=3,num_out_ch=3,num_feat=64,num_conv=32,upscale=4,act_type='prelu'))]
for name,checkpoint,model in models:
 weights=torch.load(source/checkpoint,map_location='cpu',weights_only=True);model.load_state_dict(weights.get('params_ema',weights.get('params')),strict=True);model.eval()
 path=out/(name+'-fp32.onnx');torch.onnx.export(model,torch.zeros(1,3,16,16),str(path),opset_version=17,input_names=['data'],output_names=['output'],dynamic_axes={'data':{0:'N',2:'H',3:'W'},'output':{0:'N',2:'OH',3:'OW'}},dynamo=False)
 graph=onnx.load(path);converted=float16.convert_float_to_float16(graph,keep_io_types=True);onnx.checker.check_model(converted);onnx.save(converted,out/(name+'.onnx'));print(name,'checkpoint sha256',hashlib.sha256((source/checkpoint).read_bytes()).hexdigest(),flush=True)
