<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-1he7d7sk-64zBSHVy9RL627Ba.js
// omo:x12bBO1jiZVX3FM03gqkg_ZLjcEHVqUdiwTxAXHaKhM:HayxnMA7krvh5fV7T_2cnO8GxigPToCURWN6z_CRwoM
========
// omo:OaxkQ1zXKBT2Q0hPccUFdTu7Hk6EuWzSra0nBlqvn98:dIFWbYhHUMenMSkI2a5AUnNzNBtQW4QYhntm1YRdmN0
>>>>>>>> 0df4aa676eca1ffecf1585cd8b9cfa5bb624178f:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-rv48gsxt-9nzD0eI7olY57Hhk.js
import{chmodSync as e,lstatSync as t,mkdirSync as r,readFileSync as i}from"node:fs";import{dirname as n,join as o}from"node:path";import{createHmac as s,randomBytes as a,timingSafeEqual as c}from"node:crypto";import{spawn as l}from"node:child_process";var d=class extends Error{code;reason;action;limit_chars;path_refusal;command_id;candidates;incomplete;sign_in_reason;insecure_cause;constructor(e,t,r={}){super(`${e}: ${t}`),this.name="LocalApiError",this.code=e,this.reason=t,this.action=r.action??null,void 0!==r.limit_chars&&(this.limit_chars=r.limit_chars),void 0!==r.path_refusal&&(this.path_refusal=r.path_refusal),void 0!==r.command_id&&(this.command_id=r.command_id),void 0!==r.candidates&&(this.candidates=r.candidates),void 0!==r.incomplete&&(this.incomplete=r.incomplete),void 0!==r.sign_in_reason&&(this.sign_in_reason=r.sign_in_reason),void 0!==r.insecure_cause&&(this.insecure_cause=r.insecure_cause)}},u=e=>{throw new d("protocol_violation",e)},h=e=>{let t="";for(let r=0;r<e.length;r+=3){let[i=0,n=0,o=0]=[e[r],e[r+1],e[r+2]],s=i<<16|n<<8|o;t+="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charAt(s>>18&63)+"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charAt(s>>12&63),t+=r+1<e.length?"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charAt(s>>6&63):"=",t+=r+2<e.length?"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charAt(63&s):"="}return t},p=e=>{if(!/^[A-Za-z0-9_-]*={0,2}$/.test(e))throw SyntaxError("invalid base64url");let t=e.replaceAll("-","+").replaceAll("_","/").replace(/=+$/,"");if(t.length%4==1)throw SyntaxError("invalid base64url");let r=new Uint8Array(Math.floor(3*t.length/4)),i=0,n=0,o=0;for(let e of t)n=n<<6|"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(e),i+=6,i>=8&&(i-=8,r[o++]=n>>i&255);return r},f=Uint8Array,A=e=>e.toHex?.()??(e=>Array.from(e,e=>e.toString(16).padStart(2,"0")).join(""))(e),m=e=>e.toBase64?.()??h(e),S=e=>e.toBase64?.({alphabet:"base64url",omitPadding:!0})??h(e).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,""),y=e=>f.fromBase64?.(e,{alphabet:"base64url"})??p(e),g=e=>{if(!/^[A-Za-z0-9+/]*={0,2}$/.test(e))throw SyntaxError("invalid base64");return f.fromBase64?.(e)??p(e.replaceAll("+","-").replaceAll("/","_"))},_=()=>S(a(32)),w=()=>S(a(16)),$=(e,t,r)=>{let i,n=()=>new d("protocol_violation",`${r} is not ${t} base64url bytes`);try{i=y(e)}catch(e){if(e instanceof Error)throw n();throw e}if(i.length!==t||S(i)!==e)throw n();return i},b=(e,t,r,i)=>S(s("sha256",e).update(t).update($(r,32,"a nonce")).update(i).digest()),v=(e,t,r)=>b(e,"server",t,r),I=(e,t,r)=>b(e,"client",t,r),P=(e,t)=>{let r=(new TextEncoder).encode(e),i=(new TextEncoder).encode(t);return r.length===i.length&&c(r,i)},x=async(e,t)=>{let r=Buffer.from(e,"utf16le").toString("base64"),i=l("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-EncodedCommand",r],{env:{...Object.fromEntries(Object.entries(process.env).filter(([e])=>"PSMODULEPATH"!==e.toUpperCase())),...t},stdio:["ignore","pipe","pipe"],windowsHide:!0}),n=[],o=[];i.stdout.on("data",e=>n.push(e)),i.stderr.on("data",e=>o.push(e));let s=await new Promise((e,t)=>{i.once("error",t),i.once("close",t=>e(t??-1))}),a=new TextDecoder;return{code:s,out:a.decode(Buffer.concat(n)),err:a.decode(Buffer.concat(o))}},C={lt:"<",gt:">",quot:'"',apos:"'",amp:"&"},L=/^(?:At line:\d|At .*char:\d|\+ )/,E=String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$sid = New-Object System.Security.Principal.SecurityIdentifier($env:LA_SID)
if ($env:LA_KIND -eq 'dir') {
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
} else {
  $acl = New-Object System.Security.AccessControl.FileSecurity
  $inherit = [System.Security.AccessControl.InheritanceFlags]::None
}
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid,
  [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit,
  [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule($rule)
$ownerSet = & { $ErrorActionPreference = 'Continue'; & icacls.exe $env:LA_PATH /setowner "*$($env:LA_SID)" 2>&1 | ForEach-Object { "$_" } }
if ($LASTEXITCODE -ne 0) { throw "setowner failed: $ownerSet" }
(Get-Item -LiteralPath $env:LA_PATH -Force).SetAccessControl($acl)
Write-Output 'applied'
`,O=String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class LaSddl {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
  static extern uint GetNamedSecurityInfoW(string name, int type, int info, out IntPtr owner, out IntPtr group,
    out IntPtr dacl, out IntPtr sacl, out IntPtr sd);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, int revision, int info,
    out IntPtr text, out int length);
  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr memory);
  public static string Read(string path) {
    IntPtr owner, group, dacl, sacl, sd;
    uint code = GetNamedSecurityInfoW(path, 1, 5, out owner, out group, out dacl, out sacl, out sd);
    if (code != 0) throw new Win32Exception((int)code);
    try {
      IntPtr text; int length;
      if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, 5, out text, out length))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      try { return Marshal.PtrToStringUni(text); } finally { LocalFree(text); }
    } finally { LocalFree(sd); }
  }
}
'@
[LaSddl]::Read($env:LA_PATH)
`,D=new Set(["A","D","OA","OD","AU","AL","OU","OL","ML","XA","XD","ZA","XU","SP","RA","SD","CA"]),T=/^(?:P|AI|AR|NO_ACCESS_CONTROL)/,F=/^(?:S-1-\d+(?:-\d+)+|[A-Z]{2})$/,j=(e,t)=>{let r=0;for(let i=t;i<e.length;i+=1)if('"'===e[i]){if(r<2)return;let t=e.indexOf('"',i+1);if(-1===t)return;i=t}else if("("===e[i])r+=1;else if(")"===e[i]&&(r-=1,0===r))return i},N=/^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})?$/,R=e=>{let t=e.split(";");if(t.length<6)return;let[r="",i="",n="",o="",s="",a=""]=t,c=t.length>6?t.slice(6).join(";"):void 0;return D.has(r)&&F.test(a)&&/^[A-Z]*$/.test(i)&&/^(?:[A-Z]+|0x[0-9a-fA-F]+)?$/.test(n)&&(void 0!==c||6===t.length)&&N.test(o)&&N.test(s)?{type:r,flags:i,rights:n,objectGuid:o,inheritObjectGuid:s,sid:a,extra:c}:void 0},W=e=>{let t=/^O:(S-1-\d+(?:-\d+)+|[A-Z]{2})D:/.exec(e);if(null===t)return;let r=t[1]??"",i=e.slice(t[0].length),n=[];for(let e=T.exec(i);null!==e;e=T.exec(i))n.push(e[0]),i=i.slice(e[0].length);let o=[];for(;i.length>0;){if(!i.startsWith("("))return;let e=j(i,0);if(void 0===e)return;let t=R(i.slice(1,e));if(void 0===t)return;o.push(t),i=i.slice(e+1)}return{sddl:e,owner:r,protected:n.includes("P"),flags:n.join(""),aces:o}},U=(e,t,r)=>{let[i,...n]=e.aces;return e.owner===t&&"PAI"===e.flags&&void 0!==i&&0===n.length&&"A"===i.type&&i.flags===("dir"===r?"OICI":"")&&"FA"===i.rights&&""===i.objectGuid&&""===i.inheritObjectGuid&&i.sid===t&&void 0===i.extra},k=async(e=x)=>{let{code:t,out:r}=await e("[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",{}),i=r.trim();if(0!==t||!/^S-1-[0-9-]+$/.test(i))throw new d("insecure_state_dir","the user SID is unreadable",{insecure_cause:"unreadable"});return i},G=async(e,t,r,i=x)=>{let{code:n,err:o}=await i(E,{LA_PATH:e,LA_SID:t,LA_KIND:r});if(0!==n){let e=(e=>{let t=(e??"").split(/\r?\n/).filter(e=>!e.trim().startsWith("#< CLIXML")).flatMap(e=>e.trim().startsWith("<")?(e=>[...e.matchAll(/<S(?: S="[^"]*")?>([^<]*)<\/S>/g)].map(e=>e[1]??"").join("").replace(/_x([0-9A-Fa-f]{4})_/g,(e,t)=>String.fromCharCode(Number.parseInt(t,16))).replace(/&(lt|gt|quot|apos|amp);/g,(e,t)=>C[t]??""))(e).split(/\r?\n/):[e]).map(e=>e.trim()).filter(e=>""!==e),r=t.findIndex(e=>L.test(e));return t.slice(0,-1===r?t.length:r).join(" ").slice(0,300)})(o);throw new d("insecure_state_dir","the exact DACL could not be applied"+(""===e?"":`: ${e}`),{insecure_cause:"dacl_not_exact"})}},H=async(e,t=x)=>{let{code:r,out:i}=await t(O,{LA_PATH:e}),n=0===r?W(i.trim()):void 0;if(void 0===n)throw new d("insecure_state_dir","the DACL could not be read back",{insecure_cause:"unreadable"});return n};String.raw`$attributes = [int](Get-Item -LiteralPath $env:OMO_LEVEL_PATH -Force).Attributes
$sddl = ''
if (($attributes -band ${1024}) -eq 0) { $sddl = [LaSddl]::Read($env:OMO_LEVEL_PATH) }
<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-1he7d7sk-64zBSHVy9RL627Ba.js
ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ attributes = $attributes; sddl = $sddl })`;var M="token",B="service.sock",Z=e=>{r(n(e),{recursive:!0,mode:448});try{return r(e,{mode:448}),"created"}catch(e){if("object"==typeof e&&null!==e&&"code"in e&&"EEXIST"===e.code)return"existing";throw e}},X=(e,t)=>{throw new d("insecure_state_dir",e,{...void 0===t?{}:{insecure_cause:t}})},q="unix",V=e=>`tcp:${e}`,z=e=>"object"==typeof e&&null!==e&&"code"in e&&("ENOENT"===e.code||"ENOTDIR"===e.code),K=()=>process.getuid?.()??X("this platform has no uid","unreadable"),J=(e,r,i,n=!0)=>{let o;try{o=t(e)}catch(e){if(z(e))return X(`the ${r} is missing`,"unreadable");throw e}("dir"===r?o.isDirectory():"socket"===r?o.isSocket():o.isFile())||X(`the ${r} is not a plain ${r}`,"reparse"),o.uid!==i&&X(`the ${r} belongs to another user`,"owner_other"),n&&63&o.mode&&X(`the ${r} is open to group or others`,"dacl_not_exact")},Q=e=>{let t=K();J(e,"dir",t),J(o(e,B),"socket",t),J(o(e,M),"file",t)},Y=async(t,r)=>{let i=K();J(t,r,i,!1),e(t,"dir"===r?448:384),J(t,r,i)},ee=e=>{let t;try{t=i(o(e,M),"utf8")}catch(e){if(z(e))return X("the token is missing");throw e}try{return $(t,32,"the token")}catch(e){if(e instanceof d)return X("the token is malformed");throw e}};export{Y as Bd,v as Es,A as Fd,ee as Gd,Q as Hd,U as Is,S as Kn,x as Nt,P as Os,I as Ts,H as Ud,B as Wn,g as Wr,W as hr,V as ii,k as jd,y as ni,q as oi,d as p,w as qr,G as ri,m as ti,u as ve,_ as xs,Z as zd};
========
ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ attributes = $attributes; sddl = $sddl })`;var M="token",B="service.sock",Z=e=>{r(n(e),{recursive:!0,mode:448});try{return r(e,{mode:448}),"created"}catch(e){if("object"==typeof e&&null!==e&&"code"in e&&"EEXIST"===e.code)return"existing";throw e}},X=(e,t)=>{throw new d("insecure_state_dir",e,{...void 0===t?{}:{insecure_cause:t}})},q="unix",V=e=>`tcp:${e}`,z=e=>"object"==typeof e&&null!==e&&"code"in e&&("ENOENT"===e.code||"ENOTDIR"===e.code),K=()=>process.getuid?.()??X("this platform has no uid","unreadable"),J=(e,r,i,n=!0)=>{let o;try{o=t(e)}catch(e){if(z(e))return X(`the ${r} is missing`,"unreadable");throw e}("dir"===r?o.isDirectory():"socket"===r?o.isSocket():o.isFile())||X(`the ${r} is not a plain ${r}`,"reparse"),o.uid!==i&&X(`the ${r} belongs to another user`,"owner_other"),n&&63&o.mode&&X(`the ${r} is open to group or others`,"dacl_not_exact")},Q=e=>{let t=K();J(e,"dir",t),J(o(e,B),"socket",t),J(o(e,M),"file",t)},Y=async(t,r)=>{let i=K();J(t,r,i,!1),e(t,"dir"===r?448:384),J(t,r,i)},ee=e=>{let t;try{t=i(o(e,M),"utf8")}catch(e){if(z(e))return X("the token is missing");throw e}try{return $(t,32,"the token")}catch(e){if(e instanceof d)return X("the token is malformed");throw e}};export{k as $d,x as $t,I as Es,H as Fd,ee as Hd,A as Nd,U as Os,_ as Rs,P as Ts,Q as Ud,w as Vr,S as Wn,W as _r,V as ii,Z as jd,y as ni,q as oi,d as p,B as qn,g as qr,G as ri,m as ti,u as we,v as xs,Y as zd};
>>>>>>>> 0df4aa676eca1ffecf1585cd8b9cfa5bb624178f:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-rv48gsxt-9nzD0eI7olY57Hhk.js
