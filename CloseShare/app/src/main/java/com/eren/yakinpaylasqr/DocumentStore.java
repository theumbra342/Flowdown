package com.eren.yakinpaylasqr;
import android.content.ContentResolver;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import java.io.*;
import java.util.*;

/** Storage Access Framework only: no broad storage permission or raw filesystem paths. */
public final class DocumentStore {
 private final ContentResolver resolver;private final Uri tree,root;
 public DocumentStore(ContentResolver resolver,Uri tree){this.resolver=resolver;this.tree=tree;this.root=DocumentsContract.buildDocumentUriUsingTree(tree,DocumentsContract.getTreeDocumentId(tree));}
 public static String name(ContentResolver resolver,Uri uri) throws IOException {try(Cursor c=resolver.query(uri,new String[]{OpenableColumns.DISPLAY_NAME},null,null,null)){if(c!=null&&c.moveToFirst())return TransferClient.part(c.getString(0));}throw new IOException("Dosya adı okunamadı.");}
 public static TransferClient.Entry source(ContentResolver resolver,Uri uri,String relative) throws IOException {
  String name=name(resolver,uri);long size=-1;try(Cursor c=resolver.query(uri,new String[]{OpenableColumns.SIZE},null,null,null)){if(c!=null&&c.moveToFirst()&&!c.isNull(0))size=c.getLong(0);}if(size<0)try(ParcelFileDescriptor file=resolver.openFileDescriptor(uri,"r")){if(file!=null)size=file.getStatSize();}TransferClient.length(size);
  return new TransferClient.Entry(relative==null?name:relative,size,false,()->{InputStream in=resolver.openInputStream(uri);if(in==null)throw new IOException("Dosya açılamadı.");return in;});
 }
 public List<TransferClient.Entry> sources(TransferClient client) throws Exception {List<TransferClient.Entry> entries=new ArrayList<>();walk(root,"",entries,new HashSet<>(),client,0);return entries;}
 private void walk(Uri directory,String prefix,List<TransferClient.Entry> entries,Set<String> visited,TransferClient client,int depth) throws Exception {
  client.check();String id=DocumentsContract.getDocumentId(directory);if(depth>63||!visited.add(id))throw new IOException("Klasör çok derin veya tekrar ediyor.");Uri children=DocumentsContract.buildChildDocumentsUriUsingTree(tree,id);
  try(Cursor c=resolver.query(children,new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,DocumentsContract.Document.COLUMN_DISPLAY_NAME,DocumentsContract.Document.COLUMN_MIME_TYPE},null,null,null)){
   if(c==null)throw new IOException("Klasör okunamadı.");while(c.moveToNext()){client.check();if(entries.size()>=TransferClient.MAX_ENTRIES)throw new IOException("En fazla 10.000 klasör öğesi desteklenir.");String rel=TransferClient.relative(prefix+c.getString(1));Uri child=DocumentsContract.buildDocumentUriUsingTree(tree,c.getString(0));boolean folder=DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(2));if(folder){entries.add(new TransferClient.Entry(rel,0,true,null));walk(child,rel+"/",entries,visited,client,depth+1);}else entries.add(source(resolver,child,rel));}
  }
 }
 private Set<String> childNames(Uri parent) throws IOException {Set<String> names=new HashSet<>();Uri children=DocumentsContract.buildChildDocumentsUriUsingTree(tree,DocumentsContract.getDocumentId(parent));try(Cursor c=resolver.query(children,new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME},null,null,null)){if(c==null)throw new IOException("Gelen klasörü okunamadı.");while(c.moveToNext())names.add(c.getString(0).toLowerCase(Locale.ROOT));}return names;}
 private static String mime(String name){int dot=name.lastIndexOf('.');String value=dot<0?null:MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot+1).toLowerCase(Locale.ROOT));return value==null?"application/octet-stream":value;}
 private Uri create(Uri parent,String name,boolean folder) throws IOException {Uri uri=DocumentsContract.createDocument(resolver,parent,folder?DocumentsContract.Document.MIME_TYPE_DIR:mime(name),name);if(uri==null)throw new IOException("Dosya veya klasör oluşturulamadı.");return uri;}
 public TransferClient.Destination destination(boolean folder) throws Exception {
  return new TransferClient.Destination(){
   Uri staging=create(root,".yakinqr-"+UUID.randomUUID()+(folder?"":".part"),folder);final Map<String,Uri> directories=new HashMap<>();{if(folder)directories.put("",staging);}
   private Uri ensure(String rel) throws Exception {if(directories.containsKey(rel))return directories.get(rel);TransferClient.relative(rel);int slash=rel.lastIndexOf('/');Uri parent=ensure(slash<0?"":rel.substring(0,slash));Uri uri=create(parent,rel.substring(slash+1),true);directories.put(rel,uri);return uri;}
   public void directory(String rel) throws Exception {if(!folder)throw new IOException("Dosya için klasör bilgisi geldi.");ensure(rel);}
   public OutputStream file(String rel) throws Exception {Uri uri=staging;if(folder){TransferClient.relative(rel);int slash=rel.lastIndexOf('/');uri=create(ensure(slash<0?"":rel.substring(0,slash)),rel.substring(slash+1),false);}OutputStream out=resolver.openOutputStream(uri,"wt");if(out==null)throw new IOException("Dosya yazılamadı.");return out;}
   public void commit(String name) throws Exception {TransferClient.part(name);Set<String> used=childNames(root);String target=name;int dot=folder?-1:name.lastIndexOf('.');String base=dot>0?name.substring(0,dot):name,ext=dot>0?name.substring(dot):"";for(int n=2;used.contains(target.toLowerCase(Locale.ROOT));n++)target=base+" ("+n+")"+ext;
    Uri published=DocumentsContract.renameDocument(resolver,staging,target);if(published==null)throw new IOException("Seçilen klasör dosyayı yeniden adlandırmayı desteklemiyor.");staging=published;staging=null;
   }
   public void abort(){if(staging!=null)try{DocumentsContract.deleteDocument(resolver,staging);}catch(Exception ignored){}staging=null;}
  };
 }
}
