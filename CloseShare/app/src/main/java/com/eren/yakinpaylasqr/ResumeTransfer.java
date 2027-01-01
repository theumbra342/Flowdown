package com.eren.yakinpaylasqr;
import java.io.*;
import java.net.Socket;
import java.security.MessageDigest;
import java.util.*;

/** YP10 v1 extension: one verified MiB per checkpoint, persisted on private storage. */
final class ResumeTransfer {
 static final int CHUNK=1048576;
 final TransferClient client;final File cache;final String host;final TransferClient.Progress progress;int opBase=0;
 ResumeTransfer(TransferClient client,File cache,String host,TransferClient.Progress progress){this.client=client;this.cache=cache;this.host=host;this.progress=progress;}
 static final class RemoteError extends IOException {RemoteError(String message){super(message);}}
 static final class Waiting extends IOException {}
 interface Request<T>{T run(DataInputStream in,DataOutputStream out)throws Exception;}
 <T>T rpc(int op,String token,Request<T> request)throws Exception{
  int failures=0;while(true){client.awaitReady();try(Socket socket=client.connect()){
   DataInputStream in=new DataInputStream(new BufferedInputStream(socket.getInputStream()));DataOutputStream out=new DataOutputStream(new BufferedOutputStream(socket.getOutputStream()));out.writeByte(op+opBase);TransferClient.text(out,token);return request.run(in,out);
  }catch(Waiting error){progress.changed("Bilgisayarda duraklatıldı",0,0);client.delay(1000);}catch(RemoteError error){throw error;}catch(IOException error){client.awaitReady();if(error.getMessage()!=null&&error.getMessage().startsWith("Eşleştirme kodu"))throw error;if(++failures>30)throw new IOException("Bağlantı kurulamadı. Yarım aktarım korundu; aynı öğeyi tekrar seçerek devam edebilirsin.",error);progress.changed("Bağlantı bekleniyor · "+failures,0,0);client.delay(Math.min(5000,500L*failures));}}
 }
 static void status(DataInputStream in)throws Exception{int status=in.readUnsignedByte();if(status==0)throw new RemoteError(TransferClient.text(in));if(status==2)throw new Waiting();if(status!=1)throw new RemoteError("Geçersiz aktarım yanıtı.");}
 static String hex(byte[] b){StringBuilder s=new StringBuilder();for(byte v:b)s.append(String.format(Locale.ROOT,"%02x",v&255));return s.toString();}
 static MessageDigest hash()throws Exception{return MessageDigest.getInstance("SHA-256");}
 String digest(File file)throws Exception{try(InputStream in=new FileInputStream(file)){return digest(in);}}
 String digest(InputStream in)throws Exception{MessageDigest hash=hash();byte[] b=new byte[CHUNK];int n;while((n=in.read(b))!=-1){client.awaitReady();hash.update(b,0,n);}return hex(hash.digest());}
 File session(String key)throws Exception{cache.mkdirs();File dir=new File(cache,hex(hash().digest((host+":"+key).getBytes(java.nio.charset.StandardCharsets.UTF_8))));dir.mkdirs();return dir;}
 String token(File dir)throws IOException{File file=new File(dir,"token");if(file.isFile()){try(DataInputStream in=new DataInputStream(new FileInputStream(file))){return in.readUTF();}}String token=UUID.randomUUID().toString().replace("-","");try(DataOutputStream out=new DataOutputStream(new FileOutputStream(file))){out.writeUTF(token);}return token;}
 static void clear(File file){File[] children=file.listFiles();if(children!=null)for(File child:children)clear(child);file.delete();}
 static final class Manifest{String name;boolean folder;long total;final List<TransferClient.Entry> entries=new ArrayList<>();final List<String> hashes=new ArrayList<>();}
 Manifest read(DataInputStream in)throws Exception{Manifest m=new Manifest();m.name=TransferClient.part(TransferClient.text(in));int kind=in.readUnsignedByte(),count=in.readInt();if(kind>1||count<0||count>TransferClient.MAX_ENTRIES)throw new RemoteError("Geçersiz dosya listesi.");m.folder=kind==1;Set<String> seen=new HashSet<>();for(int i=0;i<count;i++){int type=in.readUnsignedByte();String rel=TransferClient.relative(TransferClient.text(in));long size=TransferClient.length(in.readLong());String sha=TransferClient.text(in);if(type>1||!seen.add(rel.toLowerCase(Locale.ROOT))||(type==1?(size!=0||!sha.isEmpty()):!sha.matches("[a-f0-9]{64}")))throw new RemoteError("Geçersiz dosya bilgisi.");m.total=TransferClient.length(m.total+size);m.entries.add(new TransferClient.Entry(rel,size,type==1,null));m.hashes.add(sha);}if(!m.folder&&(count!=1||m.entries.get(0).folder||!m.name.equals(m.entries.get(0).name)))throw new RemoteError("Geçersiz dosya listesi.");return m;}
 void write(DataOutputStream out,Manifest m)throws Exception{TransferClient.text(out,m.name);out.writeByte(m.folder?1:0);out.writeInt(m.entries.size());for(int i=0;i<m.entries.size();i++){TransferClient.Entry e=m.entries.get(i);out.writeByte(e.folder?1:0);TransferClient.text(out,e.name);out.writeLong(e.size);TransferClient.text(out,m.hashes.get(i));}}
 void abandon(String token){try(Socket socket=client.controlConnect()){socket.setSoTimeout(2000);DataOutputStream out=new DataOutputStream(socket.getOutputStream());out.writeByte(13+opBase);TransferClient.text(out,token);out.flush();status(new DataInputStream(socket.getInputStream()));}catch(Exception ignored){}}
 void download(TransferClient.Entry entry,TransferClient.Destination destination)throws Exception{
  File dir=session("get:"+entry.id);String token=token(dir);boolean committed=false;
  try{Manifest m=rpc(8,token,(in,out)->{TransferClient.text(out,entry.id);out.flush();status(in);return read(in);});if(m.folder!=entry.folder)throw new RemoteError("Paylaşım türü değişti.");long base=0;
   for(int i=0;i<m.entries.size();i++){TransferClient.Entry e=m.entries.get(i);client.awaitReady();if(e.folder){destination.directory(e.name);continue;}File file=new File(dir,i+".part");long offset=file.length();if(offset>e.size){clear(file);offset=0;}final int index=i;
    while(offset<e.size){final long at=offset;final int length=(int)Math.min(CHUNK,e.size-offset);byte[] chunk=rpc(9,token,(in,out)->{out.writeInt(index);out.writeLong(at);out.writeInt(length);out.flush();status(in);byte[] b=new byte[length],sha=new byte[32];in.readFully(b);in.readFully(sha);if(!MessageDigest.isEqual(sha,hash().digest(b)))throw new RemoteError("Parça SHA-256 doğrulaması başarısız.");return b;});try(FileOutputStream fileOut=new FileOutputStream(file,true)){fileOut.write(chunk);fileOut.getFD().sync();}offset+=length;progress.changed(e.name,base+offset,m.total);}
    if(!file.exists())new FileOutputStream(file).close();if(!digest(file).equals(m.hashes.get(i)))throw new RemoteError("Dosya SHA-256 doğrulaması başarısız; yeniden başlat.");
    try(InputStream input=new FileInputStream(file);OutputStream output=destination.file(m.folder?e.name:"")){byte[] b=new byte[CHUNK];int n;while((n=input.read(b))!=-1){client.awaitReady();output.write(b,0,n);}}base+=e.size;
   }client.awaitReady();destination.commit(m.name);committed=true;clear(dir);try(Socket socket=client.controlConnect()){socket.setSoTimeout(2000);DataOutputStream out=new DataOutputStream(socket.getOutputStream());out.writeByte(12+opBase);TransferClient.text(out,token);out.flush();status(new DataInputStream(socket.getInputStream()));}catch(Exception ignored){}
  }catch(RemoteError error){clear(dir);abandon(token);throw error;}finally{if(!committed)destination.abort();if(client.isCancelled()){clear(dir);abandon(token);}}
 }
 void upload(String name,boolean folder,List<TransferClient.Entry> entries)throws Exception{
  Manifest m=new Manifest();m.name=TransferClient.part(name);m.folder=folder;m.entries.addAll(entries);if(entries.size()>TransferClient.MAX_ENTRIES)throw new IOException("Çok fazla dosya.");Set<String> seen=new HashSet<>();for(TransferClient.Entry e:entries){TransferClient.relative(e.name);if(!seen.add(e.name.toLowerCase(Locale.ROOT)))throw new IOException("Tekrarlı dosya yolu.");m.total=TransferClient.length(m.total+e.size);progress.changed("Doğrulama hazırlanıyor · "+e.name,0,m.total);if(e.folder)m.hashes.add("");else try(InputStream in=e.opener.open()){m.hashes.add(digest(in));}}
  ByteArrayOutputStream meta=new ByteArrayOutputStream();write(new DataOutputStream(meta),m);File dir=session("put:"+hex(hash().digest(meta.toByteArray())));String token=token(dir);
  try{boolean complete=rpc(10,token,(in,out)->{write(out,m);out.flush();status(in);return in.readUnsignedByte()==1;});long base=0;
   if(!complete){for(int i=0;i<entries.size();i++){TransferClient.Entry e=entries.get(i);if(e.folder)continue;final int index=i;long offset=rpc(11,token,(in,out)->{out.writeInt(index);out.writeLong(0);out.writeInt(0);out.flush();int st=in.readUnsignedByte();if(st==3)return in.readLong();if(st==0)throw new RemoteError(TransferClient.text(in));if(st!=1)throw new Waiting();out.write(hash().digest(new byte[0]));out.flush();status(in);return 0L;});if(offset<0||offset>e.size)throw new RemoteError("Geçersiz devam konumu.");
    try(InputStream input=e.opener.open()){byte[] chunk=new byte[CHUNK];long skipped=0;while(skipped<offset){client.awaitReady();int n=input.read(chunk,0,(int)Math.min(CHUNK,offset-skipped));if(n<0)throw new RemoteError("Kaynak değişti.");skipped+=n;}
     while(offset<e.size){client.awaitReady();int length=(int)Math.min(CHUNK,e.size-offset),read=0;while(read<length){int n=input.read(chunk,read,length-read);if(n<0)throw new RemoteError("Kaynak dosya değişti.");read+=n;}final long at=offset;final byte[] b=Arrays.copyOf(chunk,length);rpc(11,token,(in,out)->{out.writeInt(index);out.writeLong(at);out.writeInt(length);out.flush();int st=in.readUnsignedByte();if(st==3){long actual=in.readLong();if(actual==at+length)return null;throw new RemoteError("Devam konumu değişti.");}if(st==0)throw new RemoteError(TransferClient.text(in));if(st!=1)throw new Waiting();out.write(b);out.write(hash().digest(b));out.flush();status(in);return null;});offset+=length;progress.changed(e.name,base+offset,m.total);}
     if(input.read()!=-1)throw new RemoteError("Kaynak dosya değişti.");}base+=e.size;}
    rpc(12,token,(in,out)->{out.flush();status(in);return null;});}clear(dir);
  }catch(RemoteError error){clear(dir);abandon(token);throw error;}finally{if(client.isCancelled()){clear(dir);abandon(token);}}
 }
}
