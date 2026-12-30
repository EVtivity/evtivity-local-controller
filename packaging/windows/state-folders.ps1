# Copyright (c) 2026-2027 EVtivity. All rights reserved.
# SPDX-License-Identifier: BUSL-1.1

# Makes the state folders below ProgramData, or takes the ones of a controller that is set up, before
# the installer reads or writes anything there (src/native/windows-acl.ts calls it on every
# installation, upgrade and setup). Every user may make folders below ProgramData.
#
# The rule, from the outside in (Take, then Below):
# 1. A missing folder is made in one step with its final access list.
# 2. One that exists must be a real folder of the system or the administrators; otherwise the script
#    stops and changes nothing in it. Below the state folder the two services may own too.
#    Every run applies this rule the same way.
# 3. Its whole access list is replaced by the final one and read back.
# Every check and change goes through one open handle that follows no link, so what was checked is
# what is changed. An empty folder with another list is made anew: a user who may write its
# attributes can turn an empty folder into a link in place, but not one with content.
#
# Prints DONE, REFUSED <path>|<why>, or FAILED <error>, and KEEP with the last two when a controller
# was installed here before. state-folders-test.ps1 tests it on throwaway folders.
param(
  [Parameter(Mandatory)][string]$State,
  # The exact SIDs of the two services.
  [Parameter(Mandatory)][string]$Controller,
  [Parameter(Mandatory)][string]$Updater,
  # Below HKEY_LOCAL_MACHINE: where a run writes down that it was done, and the service.
  [string]$Record = 'Software\EVtivity\Local Controller',
  [string]$Service = 'SYSTEM\CurrentControlSet\Services\EvtivityLc'
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

public class RefusedException : Exception {
  public RefusedException(string path, string why) : base(path.Replace(@"\\?\", "") + "|" + why) { }
}

/// One file or folder, opened itself and never through a link.
public sealed class Entry : IDisposable {
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  struct Information {
    public uint Attributes;
    public long Created, Accessed, Written;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Information information);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint what, byte[] descriptor, uint length, out uint needed);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool SetKernelObjectSecurity(SafeFileHandle handle, uint what, byte[] descriptor);

  const uint Owner = 1, Dacl = 4, ProtectedDacl = 0x80000000, UnprotectedDacl = 0x20000000;
  readonly SafeFileHandle handle;
  public readonly string Path;
  public readonly bool IsFolder;

  /// Null when it is gone. held: nobody renames or deletes it while it is open.
  public static Entry Open(string path, bool held) {
    // READ_CONTROL, WRITE_DAC, FILE_READ_ATTRIBUTES; FILE_LIST_DIRECTORY makes the sharing count.
    // FILE_FLAG_BACKUP_SEMANTICS and FILE_FLAG_OPEN_REPARSE_POINT.
    var handle = CreateFileW(path, held ? 0x60081u : 0x60080u, held ? 3u : 7u, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    if (!handle.IsInvalid) return new Entry(path, handle);
    int error = Marshal.GetLastWin32Error();
    if (error == 2 || error == 3) return null;
    throw new RefusedException(path, "cannot be checked (" + new Win32Exception(error).Message + ")");
  }

  /// Whether nothing has this path any more. One that is being deleted cannot be opened for a moment.
  public static bool Gone(string path) {
    for (int n = 0; n < 20; n++) {
      using (var handle = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
        int error = Marshal.GetLastWin32Error();
        if (!handle.IsInvalid) return false;
        if (error == 2 || error == 3) return true;
      }
      System.Threading.Thread.Sleep(50);
    }
    return false;
  }

  Entry(string path, SafeFileHandle opened) {
    handle = opened;
    Path = path;
    try {
      Information information;
      if (!GetFileInformationByHandle(handle, out information)) throw new Win32Exception();
      IsFolder = (information.Attributes & 0x10) != 0;
      if ((information.Attributes & 0x400) != 0) throw new RefusedException(path, "is a link to another place");
      if (!IsFolder && information.Links > 1) throw new RefusedException(path, "is the same file as another one");
      // A link in the path on the way here.
      if (!string.Equals(Final(handle), path, StringComparison.OrdinalIgnoreCase)) throw new RefusedException(path, "leads to another place");
    } catch { handle.Dispose(); throw; }
  }

  static string Final(SafeFileHandle handle) {
    var text = new StringBuilder(32768);
    if (GetFinalPathNameByHandleW(handle, text, (uint)text.Capacity, 0) == 0) throw new Win32Exception();
    return text.ToString();
  }
  /// The real path of a folder whose own path may hold links of an administrator.
  public static string RealPath(string path) {
    using (var handle = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new Win32Exception();
      return Final(handle);
    }
  }

  RawSecurityDescriptor Read() {
    uint length;
    GetKernelObjectSecurity(handle, Owner | Dacl, null, 0, out length);
    var bytes = new byte[length];
    if (!GetKernelObjectSecurity(handle, Owner | Dacl, bytes, length, out length)) throw new Win32Exception();
    return new RawSecurityDescriptor(bytes, 0);
  }

  public void RequireOwner(ICollection<string> owners) {
    var owner = Read().Owner;
    if (owner == null || !owners.Contains(owner.Value)) throw new RefusedException(Path, "does not belong to the administrators");
  }

  public bool Has(string sddl) {
    RawSecurityDescriptor now = Read(), wanted = new RawSecurityDescriptor(sddl);
    if (now.DiscretionaryAcl == null) return false;
    if (((now.ControlFlags ^ wanted.ControlFlags) & ControlFlags.DiscretionaryAclProtected) != 0) return false;
    return Entries(now.DiscretionaryAcl) == Entries(wanted.DiscretionaryAcl);
  }
  /// Every entry byte by byte. All wanted ones allow, so their order means nothing.
  static string Entries(RawAcl acl) {
    var entries = new List<string>();
    foreach (GenericAce entry in acl) {
      var bytes = new byte[entry.BinaryLength];
      entry.GetBinaryForm(bytes, 0);
      entries.Add(Convert.ToBase64String(bytes));
    }
    entries.Sort(StringComparer.Ordinal);
    return string.Join(" ", entries.ToArray());
  }

  /// Replaces the whole list and reads it back.
  public void Replace(string sddl) {
    if (Has(sddl)) return;
    var wanted = new RawSecurityDescriptor(sddl);
    var bytes = new byte[wanted.BinaryLength];
    wanted.GetBinaryForm(bytes, 0);
    bool closed = (wanted.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0;
    if (!SetKernelObjectSecurity(handle, Dacl | (closed ? ProtectedDacl : UnprotectedDacl), bytes))
      throw new RefusedException(Path, "keeps its access rights (" + new Win32Exception().Message + ")");
    if (!Has(sddl)) throw new RefusedException(Path, "has other access rights than it was given");
  }

  public void Dispose() { handle.Dispose(); }
}

public static class StateFolders {
  /// The list of a folder that inherits nothing.
  static string Closed(string[] who) { return "D:P" + Entries("OICI", who); }
  /// The list everything below such a folder inherits.
  static string Inherited(bool folder, string[] who) { return "D:AI" + Entries(folder ? "OICIID" : "ID", who); }
  static string Entries(string flags, string[] who) {
    var text = new StringBuilder();
    foreach (var entry in who) text.Append("(A;" + flags + ";" + entry + ")");
    return text.ToString();
  }

  /// Written after a run that was done, where only administrators can.
  static void Write(string record) {
    using (var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
    using (var key = machine.CreateSubKey(record)) key.SetValue("FoldersSecured", 1, RegistryValueKind.DWord);
  }
  /// Whether a controller was installed here before; it chooses the advice and nothing else. The
  /// record stays when the controller is removed and its data is kept, and versions before the
  /// record have the service. A file in the folders proves nothing: every user may have put it there.
  public static bool Installed(string record, string service) {
    using (var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
    using (var written = machine.OpenSubKey(record))
    using (var installed = machine.OpenSubKey(service))
      return installed != null || (written != null && written.GetValue("FoldersSecured") != null);
  }

  /// The one way a folder is made or taken; it stays open.
  static Entry Take(string path, string[] who, ICollection<string> owners) {
    for (int n = 0; ; n++) {
      var security = new DirectorySecurity();
      security.SetSecurityDescriptorSddlForm("O:BA" + Closed(who));
      // In one step with its list; does nothing when the folder exists.
      Directory.CreateDirectory(path, security);
      var entry = Entry.Open(path, true);
      if (entry == null) throw new RefusedException(path, "was deleted meanwhile");
      try {
        if (!entry.IsFolder) throw new RefusedException(path, "is not a folder");
        entry.RequireOwner(owners);
        if (entry.Has(Closed(who))) return entry;
        if (Directory.GetFileSystemEntries(path).Length > 0) {
          entry.Replace(Closed(who));
          return entry;
        }
        if (n > 0) throw new RefusedException(path, "was changed meanwhile");
      } catch { entry.Dispose(); throw; }
      entry.Dispose();
      // Only an empty folder, and of a link only itself.
      Directory.Delete(path);
    }
  }

  /// Everything inside a folder: checks it, or gives it its final list.
  static void Below(string folder, string[] who, ICollection<string> owners, bool change) {
    foreach (var path in Directory.GetFileSystemEntries(folder)) One(path, who, owners, change);
  }
  static void One(string path, string[] who, ICollection<string> owners, bool change) {
    // A running controller deletes files and folders of its own, also while one is looked at, and may
    // make one of the same name again. Each look applies the whole rule to what is there then and
    // knows nothing of the one before. What stays wrong is reported by the innermost call.
    for (int n = 0; ; n++) {
      try { Look(path, who, owners, change); return; } catch (Exception error) {
        if (Entry.Gone(path)) return;
        if (n < 4 && !error.Data.Contains("tried")) continue;
        error.Data["tried"] = true;
        throw;
      }
    }
  }
  static void Look(string path, string[] who, ICollection<string> owners, bool change) {
    using (var entry = Entry.Open(path, false)) {
      if (entry == null) return;
      entry.RequireOwner(owners);
      if (change) entry.Replace(Inherited(entry.IsFolder, who));
      if (entry.IsFolder) Below(path, who, owners, change);
    }
  }

  public static void Secure(string state, string controller, string updater, string record) {
    const string system = "FA;;;SY", administrators = "FA;;;BA", read = "0x1200a9;;;", write = "0x1301bf;;;";
    var closed = new[] { system, administrators };
    var trusted = new HashSet<string> { "S-1-5-18", "S-1-5-32-544" };
    var withServices = new HashSet<string>(trusted) { controller, updater };
    var folders = new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase) {
      { "config", new[] { system, administrators, read + controller, read + updater } },
      { "data", new[] { system, administrators, write + controller } },
      { "updater", new[] { system, administrators, write + updater, read + controller } },
      { "updates", new[] { system, administrators, write + controller, write + updater } },
      { "logs", new[] { system, administrators, write + controller, write + updater } },
    };
    string vendor = Path.GetDirectoryName(state), name = Path.GetFileName(state);
    vendor = Path.Combine(Entry.RealPath(Path.GetDirectoryName(vendor)), Path.GetFileName(vendor));
    state = Path.Combine(vendor, name);
    // Other software of EVtivity may be below the outer folder: its users read there.
    using (Take(vendor, new[] { system, administrators, read + "BU" }, trusted))
    using (Take(state, closed, trusted)) {
      // Everything is checked before the first change inside.
      Below(state, closed, withServices, false);
      foreach (var folder in folders) {
        using (Take(Path.Combine(state, folder.Key), folder.Value, withServices))
          Below(Path.Combine(state, folder.Key), folder.Value, withServices, true);
      }
      foreach (var path in Directory.GetFileSystemEntries(state)) {
        if (!folders.ContainsKey(Path.GetFileName(path))) One(path, closed, withServices, true);
      }
    }
    Write(record);
  }
}
'@
try {
  [StateFolders]::Secure($State, $Controller, $Updater, $Record)
  'DONE'
} catch {
  $cause = $_.Exception.GetBaseException()
  if ([StateFolders]::Installed($Record, $Service)) { 'KEEP' }
  if ($cause -is [RefusedException]) { "REFUSED $($cause.Message)" }
  else { 'FAILED ' + ($cause.Message -replace '\s+', ' ') }
}
