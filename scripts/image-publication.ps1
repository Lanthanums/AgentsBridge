. (Join-Path $PSScriptRoot 'content-hash.ps1')

# PowerShell image tools run without Node. Encode into an exclusively
# created sibling so a failed encoder cannot truncate a prior capture.
function Publish-BridgeAsset([string]$Path, [scriptblock]$Write, [switch]$IncludeHash) {
    $target = [IO.Path]::GetFullPath($Path)
    $candidate = Join-Path ([IO.Path]::GetDirectoryName($target)) ('.ab-' + [Guid]::NewGuid().ToString('N') + '.pending')
    $stream = [IO.File]::Open($candidate, 'CreateNew', 'ReadWrite', 'None')
    try {
        try {
            & $Write $stream
            if ($stream.Length -eq 0) { throw 'Empty asset' }
            $stream.Flush($true)
            if ($IncludeHash) {
                # Read this candidate while it is still exclusively owned.
                $stream.Position = 0
                $digest = Get-BridgeContentHash $stream
            }
        } finally {
            $stream.Dispose()
        }
        if ([IO.File]::Exists($target)) {
            if ([IO.File]::GetAttributes($target) -band [IO.FileAttributes]::ReparsePoint) {
                throw "Expected a regular output file: $target"
            }
            # Windows PowerShell converts a plain $null path to an empty string.
            [IO.File]::Replace($candidate, $target, [Management.Automation.Language.NullString]::Value)
        } else {
            [IO.File]::Move($candidate, $target)
        }
    } catch {
        try { [IO.File]::Delete($candidate) } catch { Write-Warning $_.Exception.Message }
        throw
    }
    if ($IncludeHash) { $digest }
}

function Publish-BridgePng([Drawing.Bitmap]$Bitmap, [string]$Path, [switch]$IncludeHash) {
    Publish-BridgeAsset -Path $Path -IncludeHash:$IncludeHash -Write {
        param($Destination)
        $Bitmap.Save($Destination, [Drawing.Imaging.ImageFormat]::Png)
    }
}
