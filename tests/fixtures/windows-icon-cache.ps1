param([string]$Project, [string]$Extractor, [string]$Icon, [string]$Mode)
$ErrorActionPreference = 'Stop'
# Exercise the real producer without inspecting installed applications.
. $Extractor
function Get-FileHash { throw 'Unexpected module dependency' }
$sources = @{ fixture = $Icon }
if ($Mode -eq 'invalid') { $sources = @{ '..\escape' = $Icon } }
if ($Mode -eq 'empty') { $sources = @{} }
if ($Mode -in 'fail', 'compete') {
    $scenario = $Mode
    $publish = ${function:Publish-BridgeAsset}
    function Publish-BridgeAsset([string]$Path, [scriptblock]$Write, [switch]$IncludeHash) {
        $manifest = $Path.EndsWith('provenance.json')
        if ($manifest -and $scenario -eq 'fail') { throw 'Injected manifest failure' }
        & $publish $Path $Write -IncludeHash:$IncludeHash
        if ($manifest -and $scenario -eq 'compete') {
            # Try both a new writer and a rename after the manifest is
            # complete, before the extractor releases its in-progress marker.
            $marker = Join-Path ([IO.Path]::GetDirectoryName($Path)) '.extraction.pending'
            try {
                $other = [IO.File]::Open($marker, 'Open', 'Write', 'Delete')
                $other.Dispose()
                throw 'Unexpected admission before marker deletion'
            } catch [IO.IOException] {
                if (($_.Exception.HResult -band 0xffff) -ne 32) { throw }
            }
            try {
                [IO.File]::Move($marker, $marker + '.moved')
                throw 'Marker moved while the writer was active'
            } catch [IO.IOException] {
                if (($_.Exception.HResult -band 0xffff) -ne 32) { throw }
            }
            'Marker retained'
        }
    }
}
Export-BridgeIconCache $Project $sources
