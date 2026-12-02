#!/bin/sh
# Selected through LARK_CLI_PATH by `npm test`. Reaching this stub means a
# suite resolved lark-cli without injecting a fake runner; the real CLI must
# never be discovered, let alone executed, from the test suite.
echo "fake lark-cli: a test called lark-cli without injecting a fake runner" >&2
exit 97
