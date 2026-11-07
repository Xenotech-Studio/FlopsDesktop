"""Make deterministic synthetic microphone/reference WAVs; no sound output."""
import array
import json
import math
import sys
import wave
from pathlib import Path

folder = Path(sys.argv[1])
voice_rms = float(sys.argv[2]) if len(sys.argv) > 2 else .002

def load(name):
    with wave.open(str(folder / name), 'rb') as wav:
        assert (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (48000, 1, 2)
        values = array.array('h', wav.readframes(wav.getnframes()))
    return [v / 32768 for v in values]

def normalized(values, rms):
    scale = rms / math.sqrt(sum(v*v for v in values) / len(values))
    return [v * scale for v in values]

def write(name, values):
    with wave.open(str(folder / name), 'wb') as wav:
        wav.setparams((1, 2, 48000, 0, 'NONE', 'not compressed'))
        wav.writeframes(array.array('h', (round(max(-1, min(1, v))*32767) for v in values)).tobytes())

voice = normalized(load('voice48.wav'), voice_rms)
background = normalized(load('background48.wav'), .08)
length = 48000 * 8
reference = [background[i % len(background)] for i in range(length)]
injected = [reference[i] * (.1 if i < 1680 else .005) for i in range(length)]
for i, value in enumerate(voice):
    injected[38400+i] += value
write('input.wav', injected)
write('background.wav', reference)
(folder / 'audio.json').write_text(json.dumps({'voiceRms': voice_rms, 'voiceStart': .8, 'voiceEnd': .8 + len(voice)/48000,
    'referenceRms': .08, 'echoScaleBefore': .1, 'echoScaleAfter': .005, 'transitionSeconds': .035,
    'text': 'Please remember to bring the blue notebook to our meeting tomorrow morning.'}, indent=2))
