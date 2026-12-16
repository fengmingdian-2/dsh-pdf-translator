param([Parameter(Mandatory=$true)][string]$Path)

# Windows built-in OCR (English recognizer). Run with Windows PowerShell 5.1:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File win_ocr.ps1 -Path image.png
# Outputs one JSON array of lines: [{ "text": "...", "x": 10, "y": 20, "w": 100, "h": 15 }, ...]
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await($op, $type) {
    $task = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
    $task.Wait(-1) | Out-Null
    $task.Result
}
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$lang = New-Object Windows.Globalization.Language 'en-US'
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
if ($null -eq $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if ($null -eq $engine) {
    throw 'Windows OCR English recognizer is not installed.'
}
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$lines = New-Object System.Collections.ArrayList
foreach ($line in $result.Lines) {
    if ($null -eq $line.Words -or $line.Words.Count -eq 0) { continue }
    $x = [double]::PositiveInfinity; $y = [double]::PositiveInfinity; $x1 = 0.0; $y1 = 0.0
    $words = New-Object System.Collections.ArrayList
    foreach ($w in $line.Words) {
        $r = $w.BoundingRect
        if ($r.X -lt $x) { $x = $r.X }
        if ($r.Y -lt $y) { $y = $r.Y }
        if (($r.X + $r.Width) -gt $x1) { $x1 = $r.X + $r.Width }
        if (($r.Y + $r.Height) -gt $y1) { $y1 = $r.Y + $r.Height }
        $null = $words.Add([ordered]@{ text = $w.Text; x = [math]::Round($r.X, 2); y = [math]::Round($r.Y, 2); w = [math]::Round($r.Width, 2); h = [math]::Round($r.Height, 2) })
    }
    $null = $lines.Add([ordered]@{
        text = $line.Text
        x = [math]::Round($x, 2); y = [math]::Round($y, 2)
        w = [math]::Round($x1 - $x, 2); h = [math]::Round($y1 - $y, 2)
        words = $words
    })
}
[Console]::Out.Write((ConvertTo-Json -InputObject $lines -Depth 6 -Compress))
