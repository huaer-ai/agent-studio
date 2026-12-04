// kernel-map control loop for OpenCode (plugin API of @opencode-ai/plugin 1.x).
// Installed by install_loop.py to .opencode/plugins/kernel-map.js. It hands every
// event to the same Python checks the other agents use (.kernel-map/bin/), as
// Claude-style hook JSON, and reads their answer: exit code 2 + stderr = feedback.
//
//   before an edit  -> guard_kernel.py           throws, so the edit is refused
//   after an edit   -> check_alignment.py post   appends the violations to the tool output
//   session idle    -> check_alignment.py stop   sends the violations back as a new prompt
//
// Turn the guard off for one session on purpose: start opencode with KERNEL_GUARD=off.
import { spawn } from "node:child_process"
import { join } from "node:path"

// same matching as agent_io.py: file-editing tools get the guard and the post check
const EDIT = /write|edit|patch|replace|create_file|delete_file|move_file|rename/i
const READ = /read|view|search|list|grep|glob|find|todo/i
// a shell tool may edit anything: no guard (it has no path), but the session counts as edited
const SHELL = /bash|shell|exec|command|terminal|run_cmd|\bsh\b|zsh/i

export const KernelMapPlugin = async ({ client, directory, worktree }) => {
  const root = worktree || directory
  const bin = join(root, ".kernel-map", "bin")

  const run = (script, args, payload) =>
    new Promise((resolve) => {
      const p = spawn("python3", [join(bin, script), ...args, "--agent", "opencode"], { cwd: root })
      let out = ""
      let err = ""
      p.stdout.on("data", (d) => (out += d))
      p.stderr.on("data", (d) => (err += d))
      p.on("error", () => resolve({ code: 0, out: "", err: "" })) // no python3: fail open, CI still checks
      p.on("close", (code) => resolve({ code, out, err }))
      p.stdin.end(JSON.stringify(payload))
    })

  const edited = new Set() // sessions that edited a file (or ran a shell tool) since their last idle check
  const pending = new Set() // sessions whose last stop check returned 2: re-check at the next idle even without an edit
  const isEdit = (tool) => EDIT.test(tool || "") && !READ.test(tool || "")
  const isShell = (tool) => SHELL.test(tool || "") && !isEdit(tool)

  return {
    "tool.execute.before": async (input, output) => {
      if (!isEdit(input.tool)) return
      const r = await run("guard_kernel.py", [], { tool_name: input.tool, tool_input: output.args, cwd: root })
      if (r.code === 2) throw new Error(r.err.trim())
    },

    "tool.execute.after": async (input, output) => {
      if (isShell(input.tool) && input.sessionID) edited.add(input.sessionID)
      if (!isEdit(input.tool)) return
      if (input.sessionID) edited.add(input.sessionID)
      const r = await run("check_alignment.py", ["--hook", "post"], {
        tool_name: input.tool,
        tool_input: input.args,
        cwd: root,
        session_id: input.sessionID,
      })
      if (r.code === 2) output.output = `${output.output ?? ""}\n\n${r.err.trim()}`
    },

    event: async ({ event }) => {
      if (event.type !== "session.idle") return
      const id = event.properties?.sessionID
      // nothing edited and no failed check waiting: do not re-run it (or burn a round)
      if (id && !edited.has(id) && !pending.has(id)) return
      edited.delete(id)
      const r = await run("check_alignment.py", ["--hook", "stop"], {
        hook_event_name: "Stop",
        cwd: root,
        session_id: id,
      })
      if (r.code !== 2) pending.delete(id) // passed, or the circuit breaker let go: the loop is over
      if (r.code === 2 && id) {
        pending.add(id) // the AI may answer in words without editing: the next idle must still check
        const send = client.session.promptAsync ?? client.session.prompt
        await send.call(client.session, {
          path: { id },
          body: { parts: [{ type: "text", text: r.err.trim() }] },
        })
        return
      }
      try {
        const notice = JSON.parse(r.out || "{}").systemMessage
        if (notice) await client.app.log({ body: { service: "kernel-map", level: "warn", message: notice } })
      } catch {}
    },
  }
}
