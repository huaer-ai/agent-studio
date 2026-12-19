package hostfs

import "strings"

func applyTextEdit(before string, edit EditSpec) (string, error) {
	if edit.OldString == "" {
		return "", fsErr("FS_CONFLICT", "oldString not found")
	}
	count := strings.Count(before, edit.OldString)
	if count == 0 {
		return "", fsErr("FS_CONFLICT", "oldString not found")
	}
	if !edit.ReplaceAll && count > 1 {
		return "", fsErr("FS_CONFLICT", "oldString appears multiple times")
	}
	replCount := int64(1)
	if edit.ReplaceAll {
		replCount = int64(count)
	}
	beforeLen := int64(len(before))
	if beforeLen > MaxTextBytes {
		return "", fsErr("FS_TOO_LARGE", "edited file exceeds text RPC limit")
	}
	delta := int64(len(edit.NewString)) - int64(len(edit.OldString))
	if delta > 0 && replCount > (MaxTextBytes-beforeLen)/delta {
		return "", fsErr("FS_TOO_LARGE", "edited file exceeds text RPC limit")
	}
	var after string
	if edit.ReplaceAll {
		after = strings.ReplaceAll(before, edit.OldString, edit.NewString)
	} else {
		after = strings.Replace(before, edit.OldString, edit.NewString, 1)
	}
	if int64(len(after)) > MaxTextBytes {
		return "", fsErr("FS_TOO_LARGE", "edited file exceeds text RPC limit")
	}
	return after, nil
}
