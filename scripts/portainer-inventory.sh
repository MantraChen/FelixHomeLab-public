#!/bin/sh
# Record container identity and data mount mappings without inspecting credentials.
set -eu

format='{{.Id}}{{"\t"}}{{.Name}}{{"\t"}}{{.Image}}{{"\t"}}{{.State.Status}}{{"\t"}}{{index .Config.Labels "com.docker.compose.project"}}{{"\t"}}{{range .Mounts}}{{.Type}}:{{.Source}}->{{.Destination}};{{end}}'
containers=$(docker ps -aq)
if [ -n "$containers" ]; then
    # IDs printed by docker ps are whitespace-separated hexadecimal values.
    # shellcheck disable=SC2086
    records=$(docker inspect --type container --format "$format" $containers)
    printf '%s\n' "$records" | LC_ALL=C sort
fi
