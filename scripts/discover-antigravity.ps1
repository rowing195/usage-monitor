# Locates Antigravity's language servers and the Connect API they listen on.
#
# The bundled `antigravity-usage` CLI cannot do this reliably: its process scoring
# picks the Electron shell, which owns no sockets, so local mode always fails.
# Older language servers carry their own --csrf_token on their command line, which
# is more current than the copy in main.log. Antigravity 2.41 no longer puts it
# there; such a server is still listed, with a null csrf, and the app uses its pid
# to look the token up in Antigravity's own files.

$ErrorActionPreference = 'SilentlyContinue'

$servers = @()

Get-CimInstance Win32_Process -Filter "Name like 'language_server%'" | ForEach-Object {
  $token = $null
  if ($_.CommandLine -match '--csrf_token\s+(\S+)') { $token = $matches[1] }
  $named = $_.CommandLine -match 'antigravity'
  if ($token -or $named) {
    $ports = @(
      Get-NetTCPConnection -State Listen -OwningProcess $_.ProcessId |
        Select-Object -ExpandProperty LocalPort
    )
    if ($ports.Count -gt 0) {
      $servers += [pscustomobject]@{ pid = $_.ProcessId; csrf = $token; named = $named; ports = $ports }
    }
  }
}

# Always emit an array so the caller never has to special-case a single result.
ConvertTo-Json -InputObject @($servers) -Compress -Depth 4
