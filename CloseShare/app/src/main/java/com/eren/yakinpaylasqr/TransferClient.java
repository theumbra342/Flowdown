package com.eren.yakinpaylasqr;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;

/** YP10 TCP client. Android independent; reusable from any Java application. */
public final class TransferClient {
 public static final int MAGIC=0x59503130,MAX_ENTRIES=10000;
 public static final long MAX_SIZE=1099511627776L;
 public interface Progress { void changed(String name,long done,long total); }
 public interface Opener { InputStream open() throws IOException; }
 public interface Destination { void directory(String relative) throws Exception; OutputStream file(String relative) throws Exception; void commit(String name) throws Exception; void abort(); }
 public static final class Entry { public String id,name;public long size;public boolean folder;public int count;public Opener opener;public Entry(String name,long size,boolean folder,Opener opener){this.name=name;this.size=size;this.folder=folder;this.opener=opener;} }
 public static final class Listing { public boolean folders;public final List<Entry> items=new ArrayList<>(); }
 private final Pairing pairing;private final Progress progress;private volatile Socket socket;private volatile boolean cancelled,paused;private ResumeTransfer resume;private Boolean extension;
 public TransferClient(Pairing pairing,Progress progress){this.pairing=pairing;this.progress=progress;}
 public TransferClient(Pairing pairing,Progress progress,File cache){this(pairing,progress);resume=new ResumeTransfer(this,cache,pairing.host+":"+pairing.port,progress);}
 public boolean isCancelled(){return cancelled;}
 public void setPaused(boolean value){paused=value;if(value)closeSocket();synchronized(this){notifyAll();}}
 void closeSocket(){Socket active=socket;if(active!=null)try{active.close();}catch(IOException ignored){}}
 public void suspend(){closeSocket();}
 void awaitReady() throws IOException {check();synchronized(this){while(paused){check();try{wait(500);}catch(InterruptedException e){Thread.currentThread().interrupt();throw new IOException("Yarım aktarım korundu.");}}}check();}
 void delay(long millis)throws IOException{long until=System.currentTimeMillis()+millis;while(System.currentTimeMillis()<until){awaitReady();try{Thread.sleep(100);}catch(InterruptedException e){Thread.currentThread().interrupt();check();}}}
 Socket controlConnect()throws IOException{return new TransferClient(pairing,(n,d,t)->{}).connect();}
 boolean resumable()throws IOException{if(resume==null)return false;if(extension!=null)return extension;try(Socket active=connect()){DataOutputStream out=new DataOutputStream(active.getOutputStream());out.writeByte(7);out.flush();DataInputStream in=new DataInputStream(active.getInputStream());int length=in.readInt();if(length==1){extension=true;resume.opBase=0;}else{if(length<0||length>8192)throw new IOException("Geçersiz yetenek yanıtı.");byte[] bytes=new byte[length];in.readFully(bytes);String caps=new String(bytes,StandardCharsets.UTF_8);extension=caps.matches("(?s).*\"chunkResumeVersion\"\\s*:\\s*1(?:[,}]).*")&&caps.matches("(?s).*\"chunkResumeBase\"\\s*:\\s*33(?:[,}]).*");if(extension)resume.opBase=33;}}catch(EOFException e){extension=false;}return extension;}
 public void cancel(){cancelled=true;synchronized(this){notifyAll();}Socket active=socket;if(active!=null)try{active.close();}catch(IOException ignored){}}
 public void check() throws IOException {if(cancelled||Thread.currentThread().isInterrupted())throw new IOException("Aktarım iptal edildi.");}
 Socket connect() throws IOException {
  check();Socket active=new Socket();socket=active;try{active.connect(new InetSocketAddress(pairing.host,pairing.port),10000);active.setSoTimeout(300000);active.setTcpNoDelay(true);check();DataOutputStream out=new DataOutputStream(active.getOutputStream());out.writeInt(MAGIC);text(out,pairing.code);out.flush();if(active.getInputStream().read()!=1)throw new IOException("Eşleştirme kodu yanlış veya paylaşım yeniden başlatılmış. QR kodunu tekrar okut.");return active;}catch(IOException error){active.close();throw error;}
 }
 public Listing list() throws IOException {try{return list(4);}catch(EOFException error){check();return list(1);}}
 private Listing list(int op) throws IOException {
  try(Socket active=connect()){DataOutputStream out=new DataOutputStream(active.getOutputStream());out.writeByte(op);out.flush();DataInputStream in=new DataInputStream(new BufferedInputStream(active.getInputStream()));int count=in.readInt();if(count<0||count>MAX_ENTRIES)throw new IOException("Geçersiz paylaşım listesi.");Listing result=new Listing();result.folders=op==4;
   for(int n=0;n<count;n++){check();String id=text(in),name=part(text(in));long size=length(in.readLong());int kind=op==4?in.readUnsignedByte():0,entries=op==4?in.readInt():0;if(kind>1||entries<0||entries>MAX_ENTRIES)throw new IOException("Geçersiz paylaşım öğesi.");Entry item=new Entry(name,size,kind==1,null);item.id=id;item.count=entries;result.items.add(item);}return result;
  }
 }
 public void download(Entry entry,Destination destination) throws Exception {
  if(resumable()){resume.download(entry,destination);return;}
  boolean committed=false;try(Socket active=connect()){
   DataOutputStream out=new DataOutputStream(new BufferedOutputStream(active.getOutputStream()));DataInputStream in=new DataInputStream(new BufferedInputStream(active.getInputStream()));out.writeByte(entry.folder?5:2);text(out,entry.id);out.flush();
   if(!entry.folder){long size=length(in.readLong());try(OutputStream file=destination.file("")){receive(in,file,size,entry.name,0,size);}check();destination.commit(part(entry.name));committed=true;}
   else{int count=in.readInt();if(count<0||count>MAX_ENTRIES)throw new IOException("Geçersiz klasör listesi.");String name=part(text(in));long total=length(in.readLong()),done=0;Set<String> seen=new HashSet<>();
    for(int n=0;n<count;n++){check();int kind=in.readUnsignedByte();String relative=relative(text(in));if(kind>1||!seen.add(relative.toLowerCase(Locale.ROOT)))throw new IOException("Tekrarlı veya geçersiz klasör yolu.");if(kind==1)destination.directory(relative);else{long size=length(in.readLong());if(size>total-done)throw new IOException("Klasör boyutu tutarsız.");try(OutputStream file=destination.file(relative)){receive(in,file,size,relative,done,total);}done+=size;}}
    if(done!=total)throw new IOException("Klasör toplam boyutu uyuşmuyor.");check();destination.commit(name);committed=true;out.writeByte(1);out.flush();
   }
  }finally{if(!committed)destination.abort();}
 }
 public void upload(Entry entry) throws Exception {
  if(resumable()){resume.upload(entry.name,false,Collections.singletonList(entry));return;}
  part(entry.name);length(entry.size);try(Socket active=connect();InputStream file=entry.opener.open()){DataOutputStream out=new DataOutputStream(new BufferedOutputStream(active.getOutputStream()));out.writeByte(3);text(out,entry.name);out.writeLong(entry.size);send(file,out,entry.size,entry.name,0,entry.size);out.flush();if(active.getInputStream().read()!=1)throw new IOException("Bilgisayar dosyayı doğrulamadı.");}
 }
 public void uploadFolder(String name,List<Entry> entries) throws Exception {
  if(resumable()){resume.upload(name,true,entries);return;}
  part(name);if(entries.size()>MAX_ENTRIES)throw new IOException("En fazla 10.000 klasör öğesi desteklenir.");long total=0,done=0;Set<String> seen=new HashSet<>();for(Entry e:entries){relative(e.name);if(!seen.add(e.name.toLowerCase(Locale.ROOT)))throw new IOException("Tekrarlı dosya yolu.");if(!e.folder){length(e.size);if(e.size>MAX_SIZE-total)throw new IOException("Klasör çok büyük.");total+=e.size;}}
  try(Socket active=connect()){DataOutputStream out=new DataOutputStream(new BufferedOutputStream(active.getOutputStream()));out.writeByte(6);text(out,name);out.writeInt(entries.size());out.writeLong(total);for(Entry e:entries){check();out.writeByte(e.folder?1:0);text(out,e.name);if(!e.folder){out.writeLong(e.size);try(InputStream file=e.opener.open()){send(file,out,e.size,e.name,done,total);}done+=e.size;}}out.flush();if(active.getInputStream().read()!=1)throw new IOException("Bilgisayar klasörü doğrulamadı.");}
 }
 private void receive(DataInputStream in,OutputStream out,long size,String name,long base,long total) throws Exception {
  MessageDigest hash=MessageDigest.getInstance("SHA-256");byte[] buffer=new byte[262144];long done=0;while(done<size){awaitReady();int n=in.read(buffer,0,(int)Math.min(buffer.length,size-done));if(n<0)throw new EOFException("Aktarım yarıda kesildi.");if(n==0)continue;out.write(buffer,0,n);hash.update(buffer,0,n);done+=n;progress.changed(name,base+done,total);}byte[] expected=new byte[32];in.readFully(expected);if(!MessageDigest.isEqual(expected,hash.digest()))throw new IOException("SHA-256 doğrulaması başarısız. Dosya kaydedilmedi.");out.flush();progress.changed(name,base+done,total);
 }
 private void send(InputStream in,DataOutputStream out,long size,String name,long base,long total) throws Exception {
  MessageDigest hash=MessageDigest.getInstance("SHA-256");byte[] buffer=new byte[262144];long done=0;while(done<size){check();int n=in.read(buffer,0,(int)Math.min(buffer.length,size-done));if(n<0)throw new EOFException("Kaynak dosyanın boyutu değişti.");if(n==0)continue;out.write(buffer,0,n);hash.update(buffer,0,n);done+=n;progress.changed(name,base+done,total);}if(in.read()!=-1)throw new IOException("Kaynak dosyanın boyutu değişti.");out.write(hash.digest());progress.changed(name,base+done,total);
 }
 static long length(long size) throws IOException {if(size<0||size>MAX_SIZE)throw new IOException("Geçersiz dosya boyutu.");return size;}
 static String text(DataInputStream in) throws IOException {int length=in.readInt();if(length<0||length>8192)throw new IOException("Geçersiz metin uzunluğu.");byte[] bytes=new byte[length];in.readFully(bytes);return new String(bytes,StandardCharsets.UTF_8);}
 static void text(DataOutputStream out,String text) throws IOException {byte[] bytes=text.getBytes(StandardCharsets.UTF_8);if(bytes.length>8192)throw new IOException("Metin çok uzun.");out.writeInt(bytes.length);out.write(bytes);}
 public static String part(String name) throws IOException {if(name==null||name.isEmpty()||name.chars().anyMatch(c->c<32)||name.getBytes(StandardCharsets.UTF_8).length>220||name.equals(".")||name.equals("..")||name.matches(".*[\\\\/:*?\"<>|\\x00-\\x1f].*")||name.endsWith(".")||name.endsWith(" ")||name.matches("(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\..*)?$"))throw new IOException("Geçersiz dosya veya klasör adı.");return name;}
 public static String relative(String name) throws IOException {if(name==null||name.length()>4096||name.contains("\\"))throw new IOException("Geçersiz klasör yolu.");String[] pieces=name.split("/",-1);if(pieces.length>64)throw new IOException("Klasör çok derin.");for(String piece:pieces)part(piece);return name;}
}
