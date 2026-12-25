#!/bin/bash
# usage: batch.sh name split models n parallel [extra args]; waits for a healthy network first
cd "$(dirname "$0")/.."; set -a; . ~/.openclaw/.env; set +a
n=$1; s=$2; m=$3; k=$4; p=$5; shift 5
node eval/run.mjs --name "$n" --split "$s" --models "$m" --n "$k" --parallel "$p" "$@" > "eval/data/$n.log" 2>&1; grep -h '^==' "eval/data/$n.log"
