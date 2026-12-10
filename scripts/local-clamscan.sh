#!/bin/sh
# Match the scanner invocation used by the worker and stream the private file.
[ "$#" -eq 4 ] && [ "$3" = "--" ] || exit 2
exec docker exec -i ojt-job-hunter-scanner clamdscan --no-summary --stdout - < "$4"
