# [已废弃] 请改用标准化双组件热补丁打包脚本：tools/build-sdnc-hotfix-bundle.mjs
# 说明见设计文档：docs/sdnc-offline-upgrade-design.md §4.3
Write-Host "请使用新版打包脚本（支持 sdnc-console + sdnc-csmctl 联合打包及依赖指纹校验）：" -ForegroundColor Yellow
Write-Host "  node tools/build-sdnc-hotfix-bundle.mjs --components=console,csmctl --target-version=<ver>" -ForegroundColor Cyan
exit 1
