param([string]$Workbook)

$ErrorActionPreference = 'Stop'
if (-not $Workbook) {
    $files = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.xlsx' -File | Where-Object Name -NotLike '~$*')
    if ($files.Count -ne 1) { throw 'Specify the BOM workbook with -Workbook.' }
    $Workbook = $files[0].FullName
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.Drawing
$zip = [IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $Workbook).Path)
$out = Join-Path $PSScriptRoot 'local-data'
[void][IO.Directory]::CreateDirectory($out)
$utf8 = [Text.UTF8Encoding]::new($false)
$invariant = [Globalization.CultureInfo]::InvariantCulture

function Read-Part($path) {
    $reader = [IO.StreamReader]::new($zip.GetEntry($path).Open())
    try { return [xml]$reader.ReadToEnd() } finally { $reader.Dispose() }
}

function Split-Lines($value) {
    if ([string]::IsNullOrWhiteSpace($value)) { return }
    $lines = @($value -split '\r?\n' | ForEach-Object { $_.Trim() })
    $last = $lines.Count - 1
    while ($last -ge 0 -and -not $lines[$last]) { $last-- }
    if ($last -ge 0) { $lines[0..$last] }
}

function Get-DateValue($value) {
    if ($value -match '^\d{5}$') { return [DateTime]::FromOADate([double]$value).ToString('yyyy-MM-dd') }
    $date = [datetime]::MinValue
    if ([datetime]::TryParseExact([string]$value, 'yyyy-MM-dd', $invariant, [Globalization.DateTimeStyles]::None, [ref]$date)) {
        return $date.ToString('yyyy-MM-dd')
    }
}

function Get-Number($value) {
    if ($value -match '^(\d+(?:\.\d+)?)\s*(?:EA)?$') {
        return [decimal]::Parse($Matches[1], $invariant)
    }
}

function Get-Thumbnail($path) {
    $stream = $zip.GetEntry($path).Open()
    try {
        $image = [Drawing.Image]::FromStream($stream)
        try {
            $scale = [Math]::Min(1, 110 / [Math]::Max($image.Width, $image.Height))
            $canvas = [Drawing.Bitmap]::new([Math]::Max(1, [Math]::Round($image.Width*$scale)), [Math]::Max(1, [Math]::Round($image.Height*$scale)))
            $graphics = [Drawing.Graphics]::FromImage($canvas)
            $bytes = [IO.MemoryStream]::new()
            try {
                $graphics.Clear([Drawing.Color]::White)
                $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $graphics.DrawImage($image, 0, 0, $canvas.Width, $canvas.Height)
                $canvas.Save($bytes, [Drawing.Imaging.ImageFormat]::Jpeg)
                return 'data:image/jpeg;base64,' + [Convert]::ToBase64String($bytes.ToArray())
            } finally { $bytes.Dispose(); $graphics.Dispose(); $canvas.Dispose() }
        } finally { $image.Dispose() }
    } finally { $stream.Dispose() }
}

try {
    $strings = @((Read-Part 'xl/sharedStrings.xml').sst.si | ForEach-Object InnerText)
    $sheet = Read-Part 'xl/worksheets/sheet1.xml'
    $drawing = Read-Part 'xl/drawings/drawing1.xml'
    $media = @{}
    foreach ($link in (Read-Part 'xl/drawings/_rels/drawing1.xml.rels').Relationships.Relationship) {
        $media[$link.Id] = 'xl/' + ($link.Target -replace '^\.\./','')
    }
    $rowImages = @{}
    foreach ($anchor in $drawing.DocumentElement.ChildNodes) {
        if ($anchor.pic -and $anchor.from.col -eq '5') {
            $number = [int]$anchor.from.row + 1
            $path = $media[$anchor.pic.blipFill.blip.embed]
            if ($path -match '\.png$') { $rowImages[$number] = $path }
        }
    }
    $imageCache = @{}
    $parts = [Collections.Generic.List[object]]::new()
    $events = [Collections.Generic.List[object]]::new()
    $eventKeys = [Collections.Generic.HashSet[string]]::new()
    foreach ($row in $sheet.worksheet.sheetData.row) {
        $number = [int]$row.r
        if ($number -lt 5) { continue }
        $cells = @{}
        foreach ($cell in $row.c) {
            if ($null -ne $cell.v) {
                $column = $cell.r -replace '\d',''
                $cells[$column] = if ($cell.t -eq 's') { $strings[[int]$cell.v] } else { $cell.v }
            }
        }
        if (-not $cells.D) { continue }
        $thumb = $null
        if ($rowImages.ContainsKey($number)) {
            $path = $rowImages[$number]
            if (-not $imageCache.ContainsKey($path)) { $imageCache[$path] = Get-Thumbnail $path }
            $thumb = $imageCache[$path]
        }
        $partId = [string]$cells.D + '|' + [string]$cells.B + '|' + [string]$cells.J
        $parts.Add([pscustomobject]@{
            id=$partId; source_row=$number; model=[string]$cells.B
            assembly=([string]$cells.C -replace '\s+', ' ').Trim(); part_no=[string]$cells.D
            name=[string]$cells.E; category=[string]$cells.G; material=[string]$cells.I
            thickness=(Get-Number $cells.J); thumbnail=$thumb
        })
        foreach ($group in @(@{status='completed'; cols=@('T','U','V','X')}, @{status='pending'; cols=@('Y','Z','AA','AC')})) {
            $d,$p,$q,$c = $group.cols
            $dates = @(Split-Lines $cells[$d])
            $plates = @(Split-Lines $cells[$p])
            $pieces = @(Split-Lines $cells[$q])
            $programs = @(Split-Lines $cells[$c])
            $count = ($dates.Count, $plates.Count, $pieces.Count, $programs.Count | Measure-Object -Maximum).Maximum
            $dateMismatch = $dates.Count -gt 0 -and $dates.Count -ne $count
            $numbersMismatch = $plates.Count -gt 0 -and $pieces.Count -gt 0 -and $plates.Count -ne $pieces.Count
            for ($i = 0; $i -lt $count; $i++) {
                $date = Get-DateValue $dates[$i]
                $plate = Get-Number $plates[$i]
                $qty = Get-Number $pieces[$i]
                $review = $dateMismatch -or $numbersMismatch -or ($dates[$i] -and -not $date) -or
                    ($plates[$i] -and $null -eq $plate) -or ($pieces[$i] -and $null -eq $qty) -or
                    ($programs.Count -gt 0 -and $programs.Count -ne $count)
                $key = "$partId|$($group.status)|$($dates[$i])|$($programs[$i])"
                $id=$key
                $suffix=2
                while (-not $eventKeys.Add($id)) { $id="$key|$suffix"; $suffix++ }
                $events.Add([pscustomobject]@{
                    id=$id; part_id=$partId; status=$group.status; work_date=$(if (-not $dateMismatch -and -not $numbersMismatch) { $date })
                    original_plates=$plate; quantity=$qty; program=[string]$programs[$i]; needs_review=[bool]$review
                })
            }
        }
    }
    if (($parts | Group-Object id | Where-Object Count -gt 1).Count) { throw 'Duplicate part IDs in workbook.' }
    if ($parts.Count -eq 0) { throw 'No BOM parts found.' }
    foreach ($item in @(@{name='cutting_parts';rows=$parts}, @{name='cutting_events';rows=$events})) {
        $item.rows | Export-Csv -NoTypeInformation -Encoding UTF8 -LiteralPath (Join-Path $out ($item.name+'.csv'))
    }
    $payload = @{source=(Split-Path -Leaf $Workbook); parts=$parts; events=$events} | ConvertTo-Json -Depth 6 -Compress
    [IO.File]::WriteAllText((Join-Path $out 'preview-data.js'), ('window.CUTTING_PREVIEW = '+$payload+';'), $utf8)
    Write-Output "$($parts.Count) parts, $($events.Count) events, $($rowImages.Count) image anchors"
} finally { $zip.Dispose() }
