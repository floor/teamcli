#!/bin/sh
# The @teamcli/cli command: hands over to the `team` package it depends on. `exec` replaces this
# process, so argv, stdio, signals and the exit code are the CLI's own, with no Node start.

self=$0
case $self in */*) ;; *) self=./$self ;; esac
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in
    /*) self=$link ;;
    *) self=${self%/*}/$link ;;
  esac
done
pkg=$(CDPATH= cd -P -- "${self%/*}" && pwd) || exit 1

# Nested under this package, or hoisted beside its scope folder.
for team in "$pkg/node_modules/team/bin/team" "$pkg/../../team/bin/team"; do
  if [ -x "$team" ]; then exec "$team" "$@"; fi
done

echo 'teamcli: the team package could not be found' >&2
exit 1
