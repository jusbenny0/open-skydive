#!/bin/sh
set -eu
cd "$(dirname "$0")"
workflows=${WORKFLOWS:-"agenda quotes"}
for workflow in $workflows; do
  for scenario in normal stop limit duplicate display-loss lost-result restart; do
    sh run.sh "$workflow" "$scenario"
  done
done
