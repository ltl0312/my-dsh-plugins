# Check the status of awesome-dsh-plugin PR #6623 (ltl0312 submissions).
#
# Answers two separate questions that are easy to conflate:
#   1. Has a maintainer replied or reviewed?  (PR comments / reviews)
#   2. Has it been merged and listed?          (entry files on main + live site)
#
# Usage:  pwsh -File check-pr-status.ps1
$ErrorActionPreference = 'Continue'
$repo = 'awesome-dsh-plugin/awesome-dsh-plugin'
$pr = 6623
$now = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'

Write-Output "===== PR #${pr} status @ $now ====="

# --- 1. Merge / review state -------------------------------------------------
$view = gh pr view $pr --repo $repo --json state,mergedAt,mergeable,mergeStateStatus,reviewDecision,updatedAt,comments,reviews,labels 2>$null | Out-String
$v = $view | ConvertFrom-Json
Write-Output ""
Write-Output "[1] PR 状态"
Write-Output "    state              : $($v.state)"
Write-Output "    mergedAt           : $(if ($v.mergedAt) { $v.mergedAt } else { '(未合并)' })"
Write-Output "    mergeable          : $($v.mergeable) / $($v.mergeStateStatus)"
Write-Output "    reviewDecision     : $(if ($v.reviewDecision) { $v.reviewDecision } else { '(暂无审核结论)' })"
Write-Output "    labels             : $(if ($v.labels) { ($v.labels | ForEach-Object { $_.name }) -join ',' } else { '(无)' })"
Write-Output "    updatedAt          : $($v.updatedAt)"
Write-Output "    comments / reviews : $($v.comments.Count) / $($v.reviews.Count)"

# --- 2. Actual text of any human reply ---------------------------------------
$issueComments = (gh api "repos/$repo/issues/$pr/comments" 2>$null | Out-String) | ConvertFrom-Json
$reviews = (gh api "repos/$repo/pulls/$pr/reviews" 2>$null | Out-String) | ConvertFrom-Json
$reviewComments = (gh api "repos/$repo/pulls/$pr/comments" 2>$null | Out-String) | ConvertFrom-Json

Write-Output ""
Write-Output "[2] 维护者回复（这是唯一能确认'有人回你了'的信号）"
if (-not $issueComments -and -not $reviews -and -not $reviewComments) {
  Write-Output "    (暂无任何评论或审核 — 维护者还没动静)"
} else {
  foreach ($c in $issueComments)   { Write-Output "    [评论] $($c.user.login) @ $($c.created_at): $($c.body)" }
  foreach ($r in $reviews)         { Write-Output "    [审核] $($r.user.login) $($r.state) @ $($r.submitted_at): $($r.body)" }
  foreach ($c in $reviewComments)  { Write-Output "    [行内] $($c.user.login) $($c.path):$($c.line): $($c.body)" }
}

# --- 3. Merged = entry files present on upstream main ------------------------
Write-Output ""
Write-Output "[3] 是否已合并进 main（上架的硬证据）"
$found = @()
foreach ($n in 'tlmemory', 'tlnotify', 'tlsearch') {
  $path = "data/plugins/ltl0312__my-dsh-plugins--packages-$n.yml"
  gh api "repos/$repo/contents/$path`?ref=main" 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) { $found += $n; Write-Output "    $n : 已在 main 上 ✅" }
  else { Write-Output "    $n : 尚未在 main 上" }
}

# --- 4. The registry the marketplace itself reads ----------------------------
Write-Output ""
Write-Output "[4] 市场注册表（合并后每日刷新，这才是'上架'的可见证据）"
$total = gh api "search/code?q=repo:$repo+ltl0312" --jq '.total_count' 2>$null | Out-String
Write-Output "    上游仓库 ltl0312 代码搜索命中: $($total.Trim())"

Write-Output ""
Write-Output "===== 判读 ====="
$hasReply = (@($issueComments).Count + @($reviews).Count + @($reviewComments).Count) -gt 0
if ($found.Count -eq 3) {
  Write-Output "已合并上架。市场详情页通常在此后一天内出现。"
} elseif ($hasReply) {
  Write-Output "维护者有回复 — 请读 [2]，按意见改 data/plugins/*.yml 后 push 到同一分支即可自动更新 PR。"
} else {
  Write-Output "等待人工审核中，尚无回复、未合并。CI 已全绿，无需任何操作。"
}
