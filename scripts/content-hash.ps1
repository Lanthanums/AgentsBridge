# Both byte arrays and open streams are consumed by the Windows tools.
function Get-BridgeContentHash($InputObject) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try {
        [BitConverter]::ToString($algorithm.ComputeHash($InputObject)).Replace('-', '')
    } finally {
        $algorithm.Dispose()
    }
}
