import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { AccountError } from "./domain.ts";

// Node's 0600 does not set a Windows DACL. A same-directory staging file inherits
// the directory's ACL *before* the first write. Support simple private local stores
// only. No profile, shell interpolation, file contents, policy changes or ACL repair.
export const ACL_CHECK = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]
$trusted = @([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
$dir = $env:PI_ACCOUNT_DIRECTORY
$drive = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($dir))
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { exit 2 }
$acl = [System.IO.Directory]::GetAccessControl($dir)
if ($acl.GetOwner($sid).Value -notin $trusted) { exit 2 }
$inherits = $false
foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
  if ($rule.AccessControlType -ne 'Allow') { continue }
  if ($rule.IdentityReference.Value -notin ($trusted + 'S-1-3-0')) { exit 2 }
  if ($rule.InheritanceFlags -band [System.Security.AccessControl.InheritanceFlags]::ObjectInherit) { $inherits = $true }
}
if (!$inherits) { exit 2 }
$files = @('auth.json') + ($env:PI_ACCOUNT_STAGES -split ';')
if ([System.IO.File]::Exists([System.IO.Path]::Combine($dir, 'gpt-accounts.json'))) { $files += 'gpt-accounts.json' }
foreach ($name in $files) {
  $acl = [System.IO.File]::GetAccessControl([System.IO.Path]::Combine($dir, $name))
  if ($acl.GetOwner($sid).Value -notin $trusted -or $acl.AreAccessRulesProtected -or $acl.GetAccessRules($true, $false, $sid).Count) { exit 2 }
  $rules = $acl.GetAccessRules($false, $true, $sid)
  if (!$rules.Count) { exit 2 }
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted) { exit 2 }
  }
}
exit 0`;

export async function checkPermissions(dir: string, stages: string[], signal?: AbortSignal) {
	if (process.platform !== "win32") return;
	try {
		const root = process.env.SystemRoot!;
		const system = join(root, "System32");
		const exe = join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
		await promisify(execFile)(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ACL_CHECK], {
			cwd: system, windowsHide: true, timeout: 5000, maxBuffer: 4096, signal,
			env: { SystemRoot: root, WINDIR: root, PI_ACCOUNT_DIRECTORY: resolve(dir), PI_ACCOUNT_STAGES: stages.join(";") },
		});
	} catch {
		signal?.throwIfAborted();
		throw new AccountError("Cannot verify Windows private directory permissions. Use a local NTFS private directory with inherited permissions and do not loosen existing permissions.");
	}
}
