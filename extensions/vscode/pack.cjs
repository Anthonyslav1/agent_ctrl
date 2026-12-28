'use strict';
const fs=require('node:fs'),path=require('node:path'),z=require('node:zlib');
function pack(dir,file){
const manifest=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
const ver=manifest.version;
const root='extension/';
const content=new Map();
content.set('extension.vsixmanifest',Buffer.from('<?xml version="1.0" encoding="utf-8"?><PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011"><Metadata><Identity Language="en-US" Id="agent-control" Version="'+ver+'" Publisher="agent-control-local" /><DisplayName>Agent Control</DisplayName><Description xml:space="preserve">View Agent Control tasks, agent assignments and pending decisions.</Description><Categories>Other</Categories><Tags>agent-control</Tags><Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.90.0"/><Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui"/><Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/><Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/><Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true"/></Properties></Metadata><Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/><Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/><Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/></Assets></PackageManifest>'));
content.set('[Content_Types].xml',Buffer.from('<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+Object.entries({json:'application/json',js:'application/javascript',mjs:'application/javascript',cjs:'application/javascript',svg:'image/svg+xml',md:'text/markdown',txt:'text/plain',vsixmanifest:'text/xml'}).map(([k,v])=>'<Default Extension="'+k+'" ContentType="'+v+'"/>').join('')+'</Types>'));
const all=fs.readdirSync(dir,{recursive:true,withFileTypes:true}).filter(v=>v.isFile()).map(e=>path.relative(dir,path.join(e.parentPath,e.name))).sort();
for(const name of all){if(name.endsWith('.vsix'))continue;const posix=root+name.split(path.sep).join('/');content.set(posix,fs.readFileSync(path.join(dir,name)))}
const parts=[],index=[];let pos=0;
for(const [name,buf] of content){
 const fileName=Buffer.from(name),zip=z.deflateRawSync(buf,{level:8}),crc=z.crc32(buf);
 const h=Buffer.alloc(30);h.writeUInt32LE(0x04034b50,0);h.writeUInt16LE(20,4);h.writeUInt16LE(0x800,6);h.writeUInt16LE(8,8);h.writeUInt16LE(0x5d95,12);h.writeUInt32LE(crc,14);h.writeUInt32LE(zip.length,18);h.writeUInt32LE(buf.length,22);h.writeUInt16LE(fileName.length,26);
 const d=Buffer.alloc(46);d.writeUInt32LE(0x02014b50);d.writeUInt16LE(20,4);h.copy(d,6,4,30);d.writeUInt32LE(pos,42);index.push(d,fileName);parts.push(h,fileName,zip);pos+=30+fileName.length+zip.length
}
const end=Buffer.alloc(22),toc=Buffer.concat(index);
end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(content.size,8);end.writeUInt16LE(content.size,10);end.writeUInt32LE(toc.length,12);end.writeUInt32LE(pos,16);
fs.writeFileSync(file,Buffer.concat([...parts,toc,end]));
const verify=fs.readFileSync(file);let i=0,n=0;while(i<pos){const len=verify.readUInt16LE(i+26),p=i+30+len,stop=p+verify.readUInt32LE(i+18),name=verify.toString('utf8',i+30,p),data=z.inflateRawSync(verify.subarray(p,stop));if(!data.equals(content.get(name))||z.crc32(data)!==verify.readUInt32LE(i+14))throw Error('Corrupt '+name);i=stop;n++}
if(n!==content.size||i!==pos)throw Error('Invalid ZIP');
return {files:n,bytes:verify.length,version:ver};
}
module.exports={pack};
