param([string]$Inspector, [string]$Mode)
$ErrorActionPreference = 'Stop'

# The form is never shown. Omit ScreenshotPath to inspect only the region,
# without reading a pixel or sending any input to the desktop.
# Build a 260 x 100 physical-pixel region even on a scaled display.
Add-Type -Name FixtureDpi -Namespace WindowTests -MemberDefinition @'
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern System.IntPtr SetThreadDpiAwarenessContext(System.IntPtr context);
'@
if ([WindowTests.FixtureDpi]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero) {
    throw 'Cannot select physical fixture coordinates'
}
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
try {
    $form.FormBorderStyle = 'None'
    $form.Size = [Drawing.Size]::new(260, 100)
    $region = [Drawing.Region]::new([Drawing.Rectangle]::new(0, 0, 260, 100))
    $region.Exclude([Drawing.Rectangle]::new(0, 0, 10, 10))
    $form.Region = $region
    $handle = $form.Handle.ToInt64()
    switch ($Mode) {
        'legacy' { & $Inspector -WindowHandle $handle }
        'bound' { & $Inspector -WindowHandle $handle -WindowProcessId $PID }
        'other' { & $Inspector -WindowHandle $handle -WindowProcessId ($PID + 1) }
        'invalid' { & $Inspector -WindowHandle 0 }
        'closed' {
            $form.Dispose()
            & $Inspector -WindowHandle $handle
        }
        default { throw 'Unknown target fixture' }
    }
} catch {
    # Keep the native diagnostic independent of PowerShell's console width and locale.
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
    exit 1
} finally {
    $form.Dispose()
}
