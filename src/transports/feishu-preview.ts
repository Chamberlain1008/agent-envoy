// Offline contract only. No CLI, upload or path access. Bind confirmation to
// the exact draft and re-observe audience/availability before any future send.
import {createHash} from "node:crypto";
import {scanOutbound} from "../redaction.js";

export interface PreviewDraft {
  chat: string;
  sender: string;
  recipient: string;
  body: string;
  assets: readonly {
    kind: "image" | "file";
    label: string;
    bytes: number;
    sha256: string;
    expires: number;
    readable: boolean;
  }[];
}

export interface ObservedAudience {
  privateInternal: boolean;
  complete: boolean;
  users: readonly string[];
  bots: number;
}

export function preview(draft: PreviewDraft, audience: ObservedAudience, now: number) {
  const {chat,sender,recipient,body,assets}=draft;
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(chat) || ![sender,recipient].every(x=>/^ou_[a-zA-Z0-9_-]+$/.test(x)) ||
      sender===recipient || audience.privateInternal!==true || audience.complete!==true ||
      audience.bots!==0 || audience.users.length!==2 || ![sender,recipient].every(x=>audience.users.includes(x)))
    throw Error("AUDIENCE_UNVERIFIED");
  // Filter the displayed draft and its URL-encoded form before showing it.
  // No local reference can substitute for an approved attachment.
  let normalized=body.normalize("NFKC");
  // Decode at most twice. Reject still-encoded or malformed references
  // instead of guessing which representation another host would use.
  for(let depth=0;depth<2 && /%[0-9a-f]{2}/i.test(normalized);depth++){
    try {
      normalized=decodeURIComponent(normalized.replace(/%(?![0-9a-f]{2})/gi,"%25")).normalize("NFKC");
    } catch {
      throw Error("BLOCKED_TEXT");
    }
  }
  if (!body.trim() || /%[0-9a-f]{2}/i.test(normalized) ||
      ![body,normalized].every(text=>scanOutbound(text,{strictEmails:true}).ok) ||
      /file:\/\/|\/(?:Users|home|private|Volumes|var|tmp)\/|~\/|\b[a-z]:[\\/]/i.test(normalized))
    throw Error("BLOCKED_TEXT");
  const files=assets.map(({kind,label,bytes,sha256,expires,readable})=>{
    if (readable!==true || !Number.isSafeInteger(expires) || !Number.isFinite(now) || expires<=now)
      throw Error("UNAVAILABLE");
    if (!["image","file"].includes(kind) || !/^[-\p{L}\p{N}_ .()]{1,120}$/u.test(label) ||
        !label.trim() || !scanOutbound(label,{strictEmails:true}).ok ||
        !Number.isSafeInteger(bytes) || bytes<1 || !/^[0-9a-f]{64}$/.test(sha256))
      throw Error("INVALID_ASSET");
    return {kind,label,bytes,sha256,expires};
  });
  const visible={chat,sender,recipient,body,files};
  const version=createHash("sha256").update(JSON.stringify(visible)).digest("hex");
  return {visible,version};
}

// A matching digest is not itself user consent or an authorization to post.
export function recheckPreview(draft:PreviewDraft, audience:ObservedAudience, now:number, approvedVersion?:string) {
  const current=preview(draft,audience,now);
  if (current.version!==approvedVersion) throw Error("REVIEW_REQUIRED");
  return current.visible;
}
