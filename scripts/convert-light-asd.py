# Converts Light-ASD's published weights (https://github.com/Junhua-Liao/Light-ASD, MIT,
# weight/pretrain_AVA_CVPR.model) into models/fala-light-asd.onnx, the speaker model of "Quem fala"
# (ticket 11). Not part of the app or the checks: run once, with PyTorch and onnx installed, as
#   python -I scripts/convert-light-asd.py pretrain_AVA_CVPR.model models/fala-light-asd.onnx
# The network is declared here from the paper's architecture; the weights are read as data only. Its 3-D
# convolutions are written as 2-D ones (onnxruntime-web's WebAssembly build has no Conv3D); the output
# matches the original to about 1e-6.
import sys, torch
import torch.nn as nn


def bn(c, d3):
    return (nn.BatchNorm3d if d3 else nn.BatchNorm2d)(c, momentum=0.01, eps=0.001)


class AudioBlock(nn.Module):
    def __init__(s, i, o):
        super().__init__()
        s.m_3 = nn.Conv2d(i, o, (3, 1), padding=(1, 0), bias=False); s.bn_m_3 = bn(o, 0)
        s.t_3 = nn.Conv2d(o, o, (1, 3), padding=(0, 1), bias=False); s.bn_t_3 = bn(o, 0)
        s.m_5 = nn.Conv2d(i, o, (5, 1), padding=(2, 0), bias=False); s.bn_m_5 = bn(o, 0)
        s.t_5 = nn.Conv2d(o, o, (1, 5), padding=(0, 2), bias=False); s.bn_t_5 = bn(o, 0)
        s.last = nn.Conv2d(o, o, 1, bias=False); s.bn_last = bn(o, 0)

    def forward(s, x):
        r = torch.relu
        a = r(s.bn_t_3(s.t_3(r(s.bn_m_3(s.m_3(x))))))
        b = r(s.bn_t_5(s.t_5(r(s.bn_m_5(s.m_5(x))))))
        return r(s.bn_last(s.last(a + b)))


class VisualBlock(nn.Module):
    def __init__(s, i, o, down=False):
        super().__init__()
        st = (1, 2, 2) if down else (1, 1, 1)
        s.s_3 = nn.Conv3d(i, o, (1, 3, 3), stride=st, padding=(0, 1, 1), bias=False); s.bn_s_3 = bn(o, 1)
        s.t_3 = nn.Conv3d(o, o, (3, 1, 1), padding=(1, 0, 0), bias=False); s.bn_t_3 = bn(o, 1)
        s.s_5 = nn.Conv3d(i, o, (1, 5, 5), stride=st, padding=(0, 2, 2), bias=False); s.bn_s_5 = bn(o, 1)
        s.t_5 = nn.Conv3d(o, o, (5, 1, 1), padding=(2, 0, 0), bias=False); s.bn_t_5 = bn(o, 1)
        s.last = nn.Conv3d(o, o, 1, bias=False); s.bn_last = bn(o, 1)

    def forward(s, x):
        r = torch.relu
        a = r(s.bn_t_3(s.t_3(r(s.bn_s_3(s.s_3(x))))))
        b = r(s.bn_t_5(s.t_5(r(s.bn_s_5(s.s_5(x))))))
        return r(s.bn_last(s.last(a + b)))


class VisualEncoder(nn.Module):
    def __init__(s):
        super().__init__()
        s.block1 = VisualBlock(1, 32, True); s.block2 = VisualBlock(32, 64); s.block3 = VisualBlock(64, 128)
        s.pool = nn.MaxPool3d((1, 3, 3), stride=(1, 2, 2), padding=(0, 1, 1))

    def forward(s, x):
        x = s.block3(s.pool(s.block2(s.pool(s.block1(x)))))  # B, C, T, H, W
        return torch.amax(x, dim=(3, 4)).transpose(1, 2)  # B, T, C


class AudioEncoder(nn.Module):
    def __init__(s):
        super().__init__()
        s.block1 = AudioBlock(1, 32); s.block2 = AudioBlock(32, 64); s.block3 = AudioBlock(64, 128)
        s.pool = nn.MaxPool3d((1, 1, 3), stride=(1, 1, 2), padding=(0, 0, 1))

    def forward(s, x):
        x = s.block3(s.pool(s.block2(s.pool(s.block1(x)))))  # B, C, 13, T
        return x.mean(dim=2).transpose(1, 2)


class BGRU(nn.Module):
    def __init__(s, c):
        super().__init__()
        s.gru_forward = nn.GRU(c, c, batch_first=True); s.gru_backward = nn.GRU(c, c, batch_first=True)

    def forward(s, x):
        g = nn.functional.gelu
        x = g(s.gru_forward(x)[0])
        x = torch.flip(s.gru_backward(torch.flip(x, dims=[1]))[0], dims=[1])
        return g(x)


class ASD(nn.Module):
    def __init__(s):
        super().__init__()
        s.visualEncoder = VisualEncoder(); s.audioEncoder = AudioEncoder(); s.GRU = BGRU(128); s.fc = nn.Linear(128, 2)

    def forward(s, audio, video):  # audio: 1 x 4T x 13 MFCC; video: 1 x T x 112 x 112 gray 0..255
        a = s.audioEncoder(audio.unsqueeze(1).transpose(2, 3))
        v = s.visualEncoder(((video / 255 - 0.4161) / 0.1688).unsqueeze(1))
        x = s.fc(s.GRU(a + v))[0]
        return x[:, 1] - x[:, 0]


src, dst = sys.argv[1], sys.argv[2]
state = torch.load(src, map_location="cpu", weights_only=True)
net = ASD().eval()
ms = {k[len("model."):]: v for k, v in state.items() if k.startswith("model.")}
ms["fc.weight"] = state["lossAV.FC.weight"]; ms["fc.bias"] = state["lossAV.FC.bias"]
net.load_state_dict(ms, strict=True)
T = 25
a = torch.randn(1, 4 * T, 13); v = torch.rand(1, T, 112, 112) * 255
# onnxruntime-web's WebAssembly build has no 3-D convolution: the same network written with 2-D ops only.
F = nn.functional
def fold(conv, bnm):  # conv + batch norm -> weight, bias
    s = bnm.weight / torch.sqrt(bnm.running_var + bnm.eps)
    w = conv.weight * s.reshape(-1, *([1] * (conv.weight.dim() - 1)))
    return w, bnm.bias - bnm.running_mean * s
class Flat(nn.Module):
    def __init__(s, net, gru=True):
        super().__init__(); s.n = net; s.gru = gru
    def vblock(s, blk, x, down):  # x: T, C, H, W (one batch)
        T = x.shape[0]
        def spatial(conv, bnm, k):
            w, b = fold(conv, bnm)
            return torch.relu(F.conv2d(x, w[:, :, 0], b, stride=2 if down else 1, padding=k // 2))
        def temporal(y, conv, bnm, k):  # y: T, C, H, W -> conv over T
            w, b = fold(conv, bnm)
            Tn, C, Hh, Ww = y.shape
            z = y.permute(1, 0, 2, 3).reshape(1, C, Tn, Hh * Ww)
            z = F.conv2d(z, w[:, :, :, :, 0], b, padding=(k // 2, 0))
            return torch.relu(z.reshape(-1, Tn, Hh, Ww).permute(1, 0, 2, 3))
        y3 = temporal(spatial(blk.s_3, blk.bn_s_3, 3), blk.t_3, blk.bn_t_3, 3)
        y5 = temporal(spatial(blk.s_5, blk.bn_s_5, 5), blk.t_5, blk.bn_t_5, 5)
        w, b = fold(blk.last, blk.bn_last)
        return torch.relu(F.conv2d(y3 + y5, w[:, :, 0], b))
    def forward(s, audio, video):
        ve = s.n.visualEncoder
        x = ((video[0] / 255 - 0.4161) / 0.1688).unsqueeze(1)  # T, 1, H, W
        x = F.max_pool2d(s.vblock(ve.block1, x, True), 3, 2, 1)
        x = F.max_pool2d(s.vblock(ve.block2, x, False), 3, 2, 1)
        x = s.vblock(ve.block3, x, False)
        v = torch.amax(x, dim=(2, 3)).unsqueeze(0)  # 1, T, C
        ae = s.n.audioEncoder
        y = audio.unsqueeze(1).transpose(2, 3)  # 1, 1, 13, A
        y = F.max_pool2d(ae.block1(y), (1, 3), (1, 2), (0, 1))
        y = F.max_pool2d(ae.block2(y), (1, 3), (1, 2), (0, 1))
        y = ae.block3(y).mean(dim=2).transpose(1, 2)
        e = y + v
        if not s.gru:
            return e[0]
        x = s.n.fc(s.n.GRU(e))[0]
        return x[:, 1] - x[:, 0]
with torch.no_grad():
    flat = Flat(net).eval()
    print("max diff vs the original network:", float((flat(a, v) - net(a, v)).abs().max()))
    torch.onnx.export(flat, (a, v), dst, input_names=["audio", "video"], output_names=["score"],
                      dynamic_axes={"audio": {1: "A"}, "video": {1: "T"}, "score": {0: "T"}}, opset_version=17, dynamo=False)
print("written", dst)
