<#
================================================================================
Ragas 评估一键脚本 —— 个人知识库 RAG 系统
用法：在 PowerShell 里执行  .\run_ragas_test.ps1
      追加的参数会原样传给 ragas_test.py，例如：
        .\run_ragas_test.ps1 --limit 5
        .\run_ragas_test.ps1 --type literal --no-score

脚本只做三件事：
  1. 确认后端在跑（默认 http://127.0.0.1:3001）
  2. 找一个装了 ragas 的 Python（优先 ragas-env，其次 PATH 里的 python）
  3. 调 server/eval/ragas_test.py —— API Key、知识库、账号都由脚本自己读 server/.env

要换裁判模型或后端地址，直接设环境变量再运行，例如：
  $env:RAGAS_JUDGE_BASE_URL = "https://api.siliconflow.cn/v1"
  $env:RAGAS_JUDGE_API_KEY  = "sk-..."
  $env:RAGAS_JUDGE_MODEL    = "deepseek-ai/DeepSeek-V3"
  .\run_ragas_test.ps1 --limit 5
================================================================================
#>

[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Passthrough
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$scriptPath = Join-Path $root "server\eval\ragas_test.py"
$requirements = Join-Path $root "server\eval\requirements.txt"
$venvPython = Join-Path $root "ragas-env\Scripts\python.exe"
$apiBase = if ($env:EVAL_API_BASE) { $env:EVAL_API_BASE } else { "http://127.0.0.1:3001/api" }

if (-not (Test-Path $scriptPath)) {
    Write-Host "找不到评估脚本：$scriptPath" -ForegroundColor Red
    exit 1
}

Write-Host "=== 1/3 检查后端 ===" -ForegroundColor Cyan
try {
    $health = Invoke-RestMethod -Uri "$apiBase/health" -TimeoutSec 5
    Write-Host "OK  后端正常（db=$($health.db)）" -ForegroundColor Green
} catch {
    Write-Warning "后端不可用：$($_.Exception.Message)"
    Write-Host "请先在另一个窗口启动后端：cd server; npm run dev" -ForegroundColor Yellow
    Write-Host "注意：问答还依赖 Qdrant（默认 http://127.0.0.1:6333），它没起来时所有用例都会报「检索资料失败」。" -ForegroundColor Yellow
    exit 1
}

Write-Host "`n=== 2/3 选择 Python ===" -ForegroundColor Cyan
$candidates = @()
if ($env:RAGAS_PYTHON) { $candidates += $env:RAGAS_PYTHON }
if (Test-Path $venvPython) { $candidates += $venvPython }
$candidates += "python"

$python = $null
foreach ($candidate in $candidates) {
    try {
        & $candidate -c "import ragas, aiohttp, openai" 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) {
            $python = $candidate
            break
        }
    } catch {
        # 这个候选不可用，试下一个
    }
}

if (-not $python) {
    if (-not (Test-Path $venvPython)) {
        Write-Host "没有可用的解释器，创建虚拟环境 ragas-env ..." -ForegroundColor Yellow
        python -m venv (Join-Path $root "ragas-env")
    }
    Write-Host "安装依赖（首次约 1~2 分钟）..." -ForegroundColor Yellow
    & $venvPython -m pip install -r $requirements
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "依赖安装失败，检查网络后重试"
        exit 1
    }
    $python = $venvPython
}
Write-Host "OK  使用 $python" -ForegroundColor Green

Write-Host "`n=== 3/3 运行评估 ===" -ForegroundColor Cyan
& $python $scriptPath @Passthrough
exit $LASTEXITCODE
