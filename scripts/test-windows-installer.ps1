# Installs Vauta from the given installer, opens it, and uninstalls it again.
# Run it only on a machine that has no Vauta of its own.
param([Parameter(Mandatory)][string]$Installer)

$ErrorActionPreference = 'Stop'
$setup = Get-Item $Installer
"$($setup.Name): $([math]::Round($setup.Length / 1MB, 1)) MB"
"Windows $([Environment]::OSVersion.Version) on $([Runtime.InteropServices.RuntimeInformation]::OSArchitecture)"
Start-Process $setup -ArgumentList '/S' -Wait
$folder = Join-Path $env:LOCALAPPDATA 'Vauta'
Get-ChildItem -Recurse $folder | Select-Object -ExpandProperty FullName
function Test-Offer($type) {
  $null -ne (Get-ItemProperty "HKCU:\Software\Classes\.$type\OpenWithProgids" -ErrorAction SilentlyContinue).'Vauta.Audio'
}
foreach ($type in 'mp3', 'm4a', 'flac') {
  if (-not (Test-Offer $type)) { throw "Open with does not list Vauta for $type files." }
  $default = (Get-ItemProperty "HKCU:\Software\Classes\.$type" -ErrorAction SilentlyContinue).'(default)'
  if ($default) { throw "The installer changed what opens $type files to $default." }
}
$app = Start-Process (Join-Path $folder 'vauta.exe') -PassThru
Start-Sleep 15
$app.Refresh()
"Window title: $($app.MainWindowTitle)"
if ($app.HasExited -or $app.MainWindowTitle -ne 'Vauta') { throw 'Vauta did not open.' }
$second = Start-Process (Join-Path $folder 'vauta.exe') -PassThru
if (-not $second.WaitForExit(15000)) { throw 'A second launch did not hand over to the open window.' }
$app.Refresh()
if ($app.HasExited) { throw 'A second launch closed Vauta.' }
$app.CloseMainWindow() | Out-Null
if (-not $app.WaitForExit(10000)) { throw 'Vauta did not close.' }
Start-Process (Join-Path $folder 'uninstall.exe') -ArgumentList '/S' -Wait
Start-Sleep 5
if (Test-Path (Join-Path $folder 'vauta.exe')) { throw 'The uninstaller left Vauta behind.' }
if (Test-Offer 'mp3') { throw 'The uninstaller left Vauta under Open with.' }
