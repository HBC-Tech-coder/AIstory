<#
.SYNOPSIS
  Prepares a gitignored run directory for the default-off isolated Windows
  Linghao Passport v4 test profile.

.DESCRIPTION
  This script only validates that the operator has installed protected material
  at the exact fixed locations and writes a redacted run plan. It accepts
  protected secret file paths by reference only.

  It deliberately does not:
  - create, read or print secret values (no client secret / state seal key
    content is ever opened),
  - create or trust certificates,
  - start Next.js, a database or any service,
  - modify machine ACLs or ownership,
  - touch Docker,
  - contact the IdP,
  - deploy or publish anything.

  Run directory root: <repo>/.aistory-passport-isolated-test (gitignored).

.PARAMETER RunDirectory
  Optional run directory below the gitignored root. Defaults to a UTC timestamp
  directory.

.PARAMETER ClientSecretFile
  Optional absolute path reference. When supplied it must equal the exact fixed
  protected client-secret path below.

.PARAMETER StateSealKeyFile
  Optional absolute path reference. Must equal the exact fixed protected state
  seal key path.

.PARAMETER RegistryReceiptFile
  Optional absolute path reference. Must equal the exact fixed AIUser registry
  receipt path.

.PARAMETER HostReceiptFile
  Optional absolute path reference. Must equal the exact fixed host acceptance
  receipt path.
#>
[CmdletBinding()]
param(
  [string]$RunDirectory,
  [string]$ClientSecretFile = "C:\ProgramData\AIstory\linghao-passport-v4\isolated-test-v1\client-secret.v1",
  [string]$StateSealKeyFile = "C:\ProgramData\AIstory\linghao-passport-v4\isolated-test-v1\state-seal-key.v1",
  [string]$RegistryReceiptFile = "C:\ProgramData\AIstory\linghao-passport-v4\isolated-test-v1\registry-receipt-v1.json",
  [string]$HostReceiptFile = "C:\ProgramData\AIstory\linghao-passport-v4\isolated-test-v1\host-acceptance-v1.json"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$AllowedRoot = Join-Path $RepoRoot ".aistory-passport-isolated-test"
$ExactConfigFile = "C:\ProgramData\AIstory\linghao-passport-v4\isolated-test-v1.json"

$ExactPaths = @{
  client_secret  = "C:\ProgramData\AIstory\linghao-passport-v4\isolated-test-v1\client-secret.v1"
  state_seal_key = "C:\ProgramData\AIstory\linghao-passport-v4\isolated-test-v1\state-seal-key.v1"
  registry_receipt = "C:\ProgramData\AIstory\linghao-passport-v4\isolated-test-v1\registry-receipt-v1.json"
  host_receipt   = "C:\ProgramData\AIstory\linghao-passport-v4\isolated-test-v1\host-acceptance-v1.json"
}

$Provided = @{
  client_secret    = $ClientSecretFile
  state_seal_key   = $StateSealKeyFile
  registry_receipt = $RegistryReceiptFile
  host_receipt     = $HostReceiptFile
}

foreach ($key in $ExactPaths.Keys) {
  if ($Provided[$key] -ne $ExactPaths[$key]) {
    throw "BLOCKED_PROTECTED_PATH_REFERENCE_MISMATCH: $key must reference the exact fixed protected path."
  }
}

if ([string]::IsNullOrWhiteSpace($RunDirectory)) {
  $RunDirectory = Join-Path $AllowedRoot ((Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ"))
}

$ResolvedRun = [System.IO.Path]::GetFullPath($RunDirectory)
$ResolvedRoot = [System.IO.Path]::GetFullPath($AllowedRoot)
if (-not $ResolvedRun.StartsWith($ResolvedRoot + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "BLOCKED_RUN_DIRECTORY_OUTSIDE_GITIGNORED_ROOT"
}

New-Item -ItemType Directory -Force -Path $ResolvedRun | Out-Null

function Test-Present([string]$Path) {
  return [bool](Test-Path -LiteralPath $Path -PathType Leaf)
}

$Plan = [ordered]@{
  schema = "aistory.linghao-passport-v4-isolated-test-run-plan.v1"
  generatedAt = (Get-Date).ToUniversalTime().ToString("o")
  profile = "isolated-test-v1"
  defaultOff = $true
  selectorEnvironment = [ordered]@{
    AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE = "aistory-linghao-passport-v4-isolated-test-v1:enabled"
    AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_CONFIG_FILE = $ExactConfigFile
    NODE_ENV = "development"
  }
  protectedConfigReference = $ExactConfigFile
  protectedMaterialPresent = [ordered]@{
    clientSecret = (Test-Present $ExactPaths.client_secret)
    stateSealKey = (Test-Present $ExactPaths.state_seal_key)
    registryReceipt = (Test-Present $ExactPaths.registry_receipt)
    hostReceipt = (Test-Present $ExactPaths.host_receipt)
  }
  notPerformed = @(
    "secret_created",
    "secret_value_read",
    "certificate_trusted",
    "service_started",
    "acl_modified",
    "docker_touched",
    "idp_contacted",
    "deployed"
  )
  windowsAclValidation = "os_acl_via_fixed_inbox_powershell:Get-Acl"
}

$PlanPath = Join-Path $ResolvedRun "plan.json"
$Plan | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $PlanPath -Encoding utf8

Write-Output "RUN_DIRECTORY=$ResolvedRun"
Write-Output "PLAN=$PlanPath"
Write-Output "WINDOWS_ACL_VALIDATION=fixed_inbox_powershell_get_acl"
Write-Output "SELECTOR_ENV=AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE"
Write-Output "SELECTOR_VALUE=aistory-linghao-passport-v4-isolated-test-v1:enabled"
Write-Output "SELECTOR_NODE_ENV=development"
Write-Output "CONFIG_ENV=AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_CONFIG_FILE"
Write-Output "CONFIG_REFERENCE=$ExactConfigFile"
