# 用 PowerShell 预下载 electron-builder 所需二进制，避免 Node 内建下载卡住。
# 构建前执行: .\scripts\pre-download-builder-deps.ps1
# 或在 package.json 里用: "prebuild-deps": "powershell -ExecutionPolicy Bypass -File ./scripts/pre-download-builder-deps.ps1"

$ErrorActionPreference = "Stop"
$cacheRoot = Join-Path $env:LOCALAPPDATA "electron-builder\Cache"
$deps = @(
    @{
        Name    = "winCodeSign"
        Url     = "https://github.com/electron-userland/electron-builder-binaries/releases/download/winCodeSign-2.6.0/winCodeSign-2.6.0.7z"
        Dir     = "winCodeSign"
        MinSize = 5MB
    },
    @{
        Name    = "nsis-resources"
        Url     = "https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-resources-3.4.1/nsis-resources-3.4.1.7z"
        Dir     = "nsis-resources"
        MinSize = 500KB
    }
)

foreach ($dep in $deps) {
    $dir = Join-Path $cacheRoot $dep.Dir
    $fileName = [System.IO.Path]::GetFileName($dep.Url)
    $outPath = Join-Path $dir $fileName
    $minSize = $dep.MinSize

    if (Test-Path $outPath) {
        $len = (Get-Item $outPath).Length
        if ($len -ge $minSize) {
            Write-Host "Already cached: $outPath ($([math]::Round($len/1KB, 2)) KB)"
            continue
        }
    }

    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    Write-Host "Downloading $($dep.Name) to $outPath ..."
    try {
        Invoke-WebRequest -Uri $dep.Url -OutFile $outPath -UseBasicParsing
        Write-Host "  OK: $((Get-Item $outPath).Length) bytes"
    } catch {
        Write-Warning "  Failed: $_"
    }
}

Write-Host "Pre-download done. Run yarn build (or yarn build quick) again."
