#!/bin/zsh -l
# macOS用。Finderでダブルクリックして起動する（Windowsの manage-state.cmd に相当）。
cd "${0:A:h}" || exit 1
node --no-warnings "src/manage-state.mjs" "$@"
result=$?
# 引数付きの呼出しや非対話の実行では待たずに終了コードを返す。
if (( $# == 0 )) && [[ -t 0 ]]; then
  echo
  if (( result != 0 )); then echo "終了コード: $result"; fi
  read -k 1 "?何かキーを押すと閉じます"
fi
exit "$result"
