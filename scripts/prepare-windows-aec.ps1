param([string]$EvidenceDir = 'artifacts/aec-windows')
# Generates speech directly to files; never opens speaker output.
$ErrorActionPreference = 'Stop'
$folder = [System.IO.Path]::GetFullPath($EvidenceDir)
New-Item -ItemType Directory -Force -Path $folder | Out-Null
Add-Type -AssemblyName System.Speech
$speech = @(
    @{name='voice'; voice='Microsoft Zira Desktop'; text='Please remember to bring the blue notebook to our meeting tomorrow morning.'},
    @{name='background-tts'; voice='Microsoft David Desktop'; text='Welcome to our program. Today we explore the latest discoveries in science and technology. There are many interesting stories to share with everyone around the world.'}
)
foreach ($item in $speech) {
    $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
    try {
        $synth.SelectVoice($item.voice)
        $synth.SetOutputToWaveFile((Join-Path $folder ($item.name + '.wav')))
        $synth.Speak($item.text)
    } finally { $synth.Dispose() }
}
& ffmpeg -v error -y -i (Join-Path $folder 'voice.wav') -ar 48000 -ac 1 (Join-Path $folder 'voice48.wav')
if ($LASTEXITCODE -ne 0) { throw 'ffmpeg voice conversion failed' }
& ffmpeg -v error -y -i (Join-Path $folder 'background-tts.wav') -ar 48000 -ac 1 (Join-Path $folder 'background48.wav')
if ($LASTEXITCODE -ne 0) { throw 'ffmpeg reference conversion failed' }
& python scripts/fixtures/windows-aec-audio.py $folder
if ($LASTEXITCODE -ne 0) { throw 'synthetic mix generation failed' }
& node scripts/prepare-windows-aec.cjs $folder
if ($LASTEXITCODE -ne 0) { throw 'mute guard compilation failed' }
