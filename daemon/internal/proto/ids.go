package proto

import "regexp"

var containerIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)

// ValidContainerID reports whether id is a Docker container id or name that is safe to place in a
// `docker` argument list: it can never begin with "-" and so can never be read as a docker flag.
func ValidContainerID(id string) bool { return containerIDRe.MatchString(id) }
