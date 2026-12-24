import {readFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';

// Keep vendor assets on the installing Mac. No third-party image is shipped.
export function localize(html,apps='/Applications'){
  const tmp=mkdtempSync(join(tmpdir(),'envoy-icons-'));
  const png=path=>{
    if(!existsSync(path))return '';
    try{
      const file=join(tmp,'icon.png');
      execFileSync('/usr/bin/sips',['-s','format','png','-Z','96',path,'--out',file],{timeout:6000,stdio:'ignore'});
      const data=readFileSync(file);
      return data.readUInt32BE()===0x89504e47?data.toString('base64'):'';
    }catch{return ''}
  };
  try{
    const root=join(apps,'ChatGPT.app/Contents/Resources');
    const light=png(join(root,'icon-codex-light.png'))||png(join(apps,'Codex.app/Contents/Resources/electron.icns'));
    const dark=png(join(root,'icon-codex-dark-color.png'));
    const agy=png(join(apps,'Antigravity.app/Contents/Resources/icon.icns'));
    const img=(data,cls='')=>data?'<img class="icon-img '+cls+'" width="20" height="20" alt="" aria-hidden="true" src="data:image/png;base64,'+data+'">':'';
    const codex=light&&dark?'<picture><source media="(prefers-color-scheme: dark)" srcset="data:image/png;base64,'+dark+'">'+img(light)+'</picture>':img(light||dark);
    return html.replace('<!--codex-icon-->',codex).replace('<!--agy-icon-->',img(agy));
  }finally{rmSync(tmp,{recursive:true,force:true})}
}
