param([string]$Root, [string]$Script)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
. $Script

$path = Join-Path $Root 'test [image].png'
$bitmap = [Drawing.Bitmap]::new(3, 4)
try {
    $bitmap.SetPixel(1, 2, [Drawing.Color]::CornflowerBlue)
    $bitmap.Save((Join-Path $Root 'expected.png'), [Drawing.Imaging.ImageFormat]::Png)
    Publish-BridgePng $bitmap $path
    Publish-BridgePng $bitmap (Join-Path $Root 'fresh.png')
} finally {
    $bitmap.Dispose()
}

$errorText = $null
try {
    Publish-BridgeAsset $path {
        param($Stream)
        $Stream.WriteByte(0)
        throw 'injected encoder failure'
    }
} catch { $errorText = $_.Exception.Message }
if ($errorText -ne 'injected encoder failure') { throw 'Missing original encoder failure' }

$lock = [IO.File]::Open($path, 'Open', 'Read', 'None')
try {
    $rejected = $false
    try { Publish-BridgeAsset $path { param($Stream) $Stream.WriteByte(1) } }
    catch { $rejected = $true }
    if (-not $rejected) { throw 'Locked file was replaced' }
} finally { $lock.Dispose() }
