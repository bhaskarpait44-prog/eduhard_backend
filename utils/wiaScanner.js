'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WINDOWS = process.platform === 'win32';

const WIA_FORMAT_IDS = {
  jpeg: '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}',
  png: '{B96B3CAF-0728-11D3-9D7B-0000F81EF32E}',
  bmp: '{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}',
};

const WIA_COLOR_INTENTS = {
  color: 1,
  grayscale: 2,
  bw: 4,
};

const PAPER_DIMENSIONS_INCHES = {
  a4: { width: 8.27, height: 11.69 },
  letter: { width: 8.5, height: 11.0 },
  legal: { width: 8.5, height: 14.0 },
  passport: { width: 2.0, height: 2.5 },
};

function cleanPowerShellError(raw = '') {
  const str = String(raw || '').trim();
  if (!str.startsWith('#< CLIXML')) return str;
  const matches = [...str.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)]
    .map((m) => m[1].replace(/_x000D__x000A_/g, '\n').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim())
    .filter(Boolean);
  return matches.length > 0 ? matches.join('\n') : str;
}

function runPowerShell(script, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const msg = cleanPowerShellError(stderr || err.message || 'PowerShell execution failed');
          return reject(new Error(msg));
        }
        resolve((stdout || '').trim());
      }
    );
  });
}

async function listScanners() {
  if (!IS_WINDOWS) {
    return {
      supported: false,
      platform: process.platform,
      devices: [],
      printers: [],
      message: 'Hardware WIA scanning is only supported on Windows servers.',
    };
  }

  const script = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$dm = New-Object -ComObject WIA.DeviceManager
$devices = @()

for ($i = 1; $i -le $dm.DeviceInfos.Count; $i++) {
  $info = $dm.DeviceInfos.Item($i)
  $props = @{}
  foreach ($p in $info.Properties) {
    try { $props[$p.Name] = $p.Value } catch {}
  }

  $typeLabel = switch ($info.Type) {
    1 { 'Scanner' }
    2 { 'Camera' }
    3 { 'Video' }
    default { 'Imaging Device' }
  }

  $supportsFeeder = $false
  $supportsDuplex = $false
  $maxDpi = 600
  $minDpi = 75

  try {
    $dev = $info.Connect()
    $devProps = @{}
    foreach ($dp in $dev.Properties) {
      try { $devProps[[string]$dp.PropertyID] = $dp.Value } catch {}
    }
    if ($devProps.ContainsKey('3086')) {
      $caps = [int]$devProps['3086']
      $supportsFeeder = (($caps -band 1) -ne 0)
      $supportsDuplex = (($caps -band 4) -ne 0)
    }
    if ($dev.Items.Count -ge 1) {
      $item = $dev.Items.Item(1)
      foreach ($ip in $item.Properties) {
        if ($ip.PropertyID -eq 6147 -and $ip.SubType -eq 1) {
          try {
            $minDpi = [int]$ip.SubTypeMin
            $maxDpi = [int]$ip.SubTypeMax
          } catch {}
        }
      }
    }
  } catch {}

  $devices += [PSCustomObject]@{
    id = [string]$info.DeviceID
    type = $typeLabel
    typeCode = [int]$info.Type
    name = [string]($props['Name'])
    manufacturer = [string]($props['Manufacturer'])
    description = [string]($props['Description'])
    port = [string]($props['Port'])
    supportsFeeder = $supportsFeeder
    supportsDuplex = $supportsDuplex
    minDpi = $minDpi
    maxDpi = $maxDpi
  }
}

$printers = @(
  Get-CimInstance -ClassName Win32_Printer -ErrorAction SilentlyContinue |
  Where-Object {
    $_.DriverName -notmatch 'Microsoft|OneNote|Fax'
  } |
  Select-Object Name, DriverName, PortName, Default, WorkOffline, PrinterStatus
)

$imagingPnp = @(
  Get-PnpDevice -Class Image -ErrorAction SilentlyContinue |
  Select-Object FriendlyName, Manufacturer, Status, InstanceId
)

[PSCustomObject]@{
  supported = $true
  platform = 'win32'
  devices = @($devices)
  printers = @($printers)
  imagingDevices = @($imagingPnp)
} | ConvertTo-Json -Depth 5 -Compress
`;

  const raw = await runPowerShell(script, 25000);
  if (!raw) {
    return { supported: true, platform: 'win32', devices: [], printers: [], imagingDevices: [] };
  }
  const parsed = JSON.parse(raw);
  return {
    supported: Boolean(parsed.supported),
    platform: parsed.platform || 'win32',
    devices: Array.isArray(parsed.devices) ? parsed.devices : (parsed.devices ? [parsed.devices] : []),
    printers: Array.isArray(parsed.printers) ? parsed.printers : (parsed.printers ? [parsed.printers] : []),
    imagingDevices: Array.isArray(parsed.imagingDevices) ? parsed.imagingDevices : (parsed.imagingDevices ? [parsed.imagingDevices] : []),
  };
}

async function scanWithWia({
  deviceId = '',
  dpi = 300,
  colorMode = 'color',
  source = 'flatbed',
  paperSize = 'a4',
  format = 'jpeg',
  useNativeDialog = false,
} = {}) {
  if (!IS_WINDOWS) {
    throw Object.assign(new Error('Hardware WIA scanning is only available on Windows.'), { status: 400 });
  }

  const safeFormat = format === 'png' ? 'png' : 'jpeg';
  const formatGuid = WIA_FORMAT_IDS[safeFormat];
  const colorIntent = WIA_COLOR_INTENTS[colorMode] || WIA_COLOR_INTENTS.color;
  const safeDpi = Math.max(75, Math.min(1200, parseInt(dpi, 10) || 300));
  const paper = PAPER_DIMENSIONS_INCHES[paperSize] || null;

  const tmpRawFile = path.join(os.tmpdir(), `educore_scan_raw_${Date.now()}_${Math.round(Math.random() * 1e6)}.tmp`);
  const tmpFile = path.join(os.tmpdir(), `educore_scan_${Date.now()}_${Math.round(Math.random() * 1e6)}.${safeFormat === 'png' ? 'png' : 'jpg'}`);

  const escapedDeviceId = String(deviceId || '').replace(/'/g, "''");
  const escapedRawPath = tmpRawFile.replace(/'/g, "''");
  const escapedOutPath = tmpFile.replace(/'/g, "''");
  const paperWidthIn = paper ? paper.width : 0;
  const paperHeightIn = paper ? paper.height : 0;
  const sourceFlag = source === 'feeder' ? 1 : 2;
  const nativeFlag = useNativeDialog ? '$true' : '$false';

  const script = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$rawPath = '${escapedRawPath}'
$outPath = '${escapedOutPath}'
$targetId = '${escapedDeviceId}'
$useDialog = ${nativeFlag}
$targetFormat = '${safeFormat}'
$formatGuid = '${formatGuid}'
$bmpGuid = '${WIA_FORMAT_IDS.bmp}'
$desiredDpi = ${safeDpi}
$colorIntent = ${colorIntent}
$sourceFlag = ${sourceFlag}
$paperW = ${paperWidthIn}
$paperH = ${paperHeightIn}

function Set-WiaProp($props, [int]$propId, $val) {
  foreach ($p in $props) {
    if ($p.PropertyID -eq $propId -and -not $p.IsReadOnly) {
      try {
        if ($p.SubType -eq 1) {
          $min = [int]$p.SubTypeMin
          $max = [int]$p.SubTypeMax
          if ($val -lt $min) { $val = $min }
          if ($val -gt $max) { $val = $max }
        }
        $p.Value = $val
      } catch {}
      return $true
    }
  }
  return $false
}

$img = $null
$deviceName = 'Windows Scanner'

if ($useDialog) {
  $dlg = New-Object -ComObject WIA.CommonDialog
  $img = $dlg.ShowAcquireImage(1, $colorIntent, 65536, $bmpGuid, $false, $true, $false)
  if (-not $img) {
    throw 'Scan was cancelled or no scanner image was acquired.'
  }
} else {
  $dm = New-Object -ComObject WIA.DeviceManager
  $targetInfo = $null
  for ($i = 1; $i -le $dm.DeviceInfos.Count; $i++) {
    $info = $dm.DeviceInfos.Item($i)
    if (-not $targetId -or $info.DeviceID -eq $targetId) {
      if ($info.Type -eq 1 -or $targetId) {
        $targetInfo = $info
        break
      }
    }
  }
  if (-not $targetInfo -and $dm.DeviceInfos.Count -gt 0) {
    $targetInfo = $dm.DeviceInfos.Item(1)
  }
  if (-not $targetInfo) {
    throw 'No WIA scanner detected. Power on your scanner, connect USB/Wi-Fi, and ensure WIA drivers are installed.'
  }

  try { $deviceName = [string]($targetInfo.Properties.Item('Name').Value) } catch {}
  $dev = $targetInfo.Connect()
  Set-WiaProp $dev.Properties 3088 $sourceFlag | Out-Null

  if ($dev.Items.Count -lt 1) {
    throw 'Scanner has no scan items available.'
  }
  $item = $dev.Items.Item(1)

  Set-WiaProp $item.Properties 6146 $colorIntent | Out-Null
  Set-WiaProp $item.Properties 6147 $desiredDpi | Out-Null
  Set-WiaProp $item.Properties 6148 $desiredDpi | Out-Null

  $actualDpiX = $desiredDpi
  $actualDpiY = $desiredDpi
  foreach ($p in $item.Properties) {
    if ($p.PropertyID -eq 6147) { try { $actualDpiX = [int]$p.Value } catch {} }
    if ($p.PropertyID -eq 6148) { try { $actualDpiY = [int]$p.Value } catch {} }
  }

  Set-WiaProp $item.Properties 6149 0 | Out-Null
  Set-WiaProp $item.Properties 6150 0 | Out-Null

  if ($paperW -gt 0 -and $paperH -gt 0) {
    $extX = [int][Math]::Round($paperW * $actualDpiX)
    $extY = [int][Math]::Round($paperH * $actualDpiY)
    Set-WiaProp $item.Properties 6151 $extX | Out-Null
    Set-WiaProp $item.Properties 6152 $extY | Out-Null
  }

  try {
    $img = $item.Transfer($formatGuid)
  } catch {
    try {
      $img = $item.Transfer($bmpGuid)
    } catch {
      $img = $item.Transfer()
    }
  }
}

if (Test-Path $rawPath) { Remove-Item -Path $rawPath -Force }
$img.SaveFile($rawPath)

$imgWidth = [int]$img.Width
$imgHeight = [int]$img.Height

if (Test-Path $outPath) { Remove-Item -Path $outPath -Force }

if ($img.FormatID -eq $formatGuid) {
  Move-Item -Path $rawPath -Destination $outPath -Force
} else {
  $srcImg = [System.Drawing.Image]::FromFile($rawPath)
  try {
    $imgWidth = $srcImg.Width
    $imgHeight = $srcImg.Height
    if ($targetFormat -eq 'png') {
      $srcImg.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    } else {
      $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
      $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]88)
      $srcImg.Save($outPath, $codec, $ep)
    }
  } finally {
    $srcImg.Dispose()
  }
}

[PSCustomObject]@{
  deviceName = $deviceName
  width = $imgWidth
  height = $imgHeight
  dpi = $desiredDpi
} | ConvertTo-Json -Compress
`;

  try {
    const raw = await runPowerShell(script, 120000);
    const meta = raw ? JSON.parse(raw) : {};
    const buffer = await fs.promises.readFile(tmpFile);
    const mimeType = safeFormat === 'png' ? 'image/png' : 'image/jpeg';

    return {
      buffer,
      mimeType,
      base64: buffer.toString('base64'),
      dataUrl: `data:${mimeType};base64,${buffer.toString('base64')}`,
      size: buffer.length,
      width: meta.width || null,
      height: meta.height || null,
      dpi: meta.dpi || safeDpi,
      deviceName: meta.deviceName || 'Windows Scanner',
    };
  } finally {
    fs.promises.unlink(tmpRawFile).catch(() => {});
    fs.promises.unlink(tmpFile).catch(() => {});
  }
}

module.exports = {
  listScanners,
  scanWithWia,
};
