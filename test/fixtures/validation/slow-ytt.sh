#!/bin/sh
# Test stub for ytt: the first call fails slowly, later calls pass at once.
# The call count is kept in the file named by YTT_STUB_STATE.
count=$(cat "$YTT_STUB_STATE" 2>/dev/null || echo 0)
echo $((count + 1)) > "$YTT_STUB_STATE"
if [ "$count" = "0" ]; then
  sleep 2
  echo "ytt: Error: " >&2
  echo "- slow failure" >&2
  echo "    in <toplevel>" >&2
  echo "      template.yaml:3 | name: #@ data.values.name" >&2
  exit 1
fi
exit 0
