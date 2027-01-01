package com.eren.yakinpaylasqr;
import android.database.*;
import android.net.Uri;
import android.os.*;
import android.provider.DocumentsContract;
import android.provider.DocumentsProvider;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
public final class FixtureDocuments extends DocumentsProvider {
 static final String AUTH="com.eren.yakinpaylasqr.test.documents";File base;
 @Override public boolean onCreate(){try{base=new File(getContext().getFilesDir(),"fixture-documents").getCanonicalFile();}catch(IOException error){throw new IllegalStateException(error);}base.mkdirs();getContext().grantUriPermission("com.eren.yakinpaylasqr",Uri.parse("content://"+AUTH),android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION|android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION|android.content.Intent.FLAG_GRANT_PREFIX_URI_PERMISSION);return true;}
 @Override public boolean isChildDocument(String parent,String child){try{return file(child).toPath().startsWith(file(parent).toPath());}catch(FileNotFoundException error){return false;}}
 File file(String id) throws FileNotFoundException {try{File result=new File(base,id).getCanonicalFile();if(!result.toPath().startsWith(base.getCanonicalFile().toPath()))throw new IOException();return result;}catch(IOException error){throw new FileNotFoundException("Invalid test path");}}
 String id(File file){return base.toPath().relativize(file.toPath()).toString().replace(File.separatorChar,'/');}
 @Override public Bundle call(String method,String arg,Bundle extras){if(method.equals("reset")){try{delete(base);base.mkdirs();new File(base,"incoming").mkdirs();File outgoing=new File(base,"outgoing");new File(outgoing,"Empty").mkdirs();Files.write(new File(outgoing,"tablet.txt").toPath(),"Tablet fixture bytes".getBytes(StandardCharsets.UTF_8));try(InputStream in=getContext().getAssets().open("pairing.gif")){Files.copy(in,new File(base,"pairing.gif").toPath());}return Bundle.EMPTY;}catch(Exception error){throw new IllegalStateException(error);}}return super.call(method,arg,extras);}
 static void delete(File file){if(file.isDirectory()){File[] children=file.listFiles();if(children!=null)for(File child:children)delete(child);}file.delete();}
 @Override public Cursor queryRoots(String[] projection){return new MatrixCursor(projection==null?new String[]{DocumentsContract.Root.COLUMN_ROOT_ID}:projection);}
 @Override public Cursor queryDocument(String documentId,String[] projection) throws FileNotFoundException {MatrixCursor cursor=new MatrixCursor(projection==null?columns():projection);row(cursor,file(documentId));return cursor;}
 @Override public Cursor queryChildDocuments(String parentId,String[] projection,String sort) throws FileNotFoundException {MatrixCursor cursor=new MatrixCursor(projection==null?columns():projection);File[] children=file(parentId).listFiles();if(children!=null)for(File child:children)row(cursor,child);return cursor;}
 String[] columns(){return new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,DocumentsContract.Document.COLUMN_DISPLAY_NAME,DocumentsContract.Document.COLUMN_MIME_TYPE,DocumentsContract.Document.COLUMN_SIZE,DocumentsContract.Document.COLUMN_FLAGS};}
 void row(MatrixCursor cursor,File file){MatrixCursor.RowBuilder row=cursor.newRow();for(String column:cursor.getColumnNames()){Object value=null;if(column.equals(DocumentsContract.Document.COLUMN_DOCUMENT_ID))value=id(file);else if(column.equals(DocumentsContract.Document.COLUMN_DISPLAY_NAME))value=file.getName();else if(column.equals(DocumentsContract.Document.COLUMN_MIME_TYPE))value=file.isDirectory()?DocumentsContract.Document.MIME_TYPE_DIR:file.getName().endsWith("gif")?"image/gif":"application/octet-stream";else if(column.equals(DocumentsContract.Document.COLUMN_SIZE))value=file.length();else if(column.equals(DocumentsContract.Document.COLUMN_FLAGS))value=DocumentsContract.Document.FLAG_SUPPORTS_WRITE|DocumentsContract.Document.FLAG_SUPPORTS_DELETE|DocumentsContract.Document.FLAG_SUPPORTS_RENAME|DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE;row.add(value);}}
 @Override public String getDocumentType(String id) throws FileNotFoundException {return file(id).isDirectory()?DocumentsContract.Document.MIME_TYPE_DIR:"application/octet-stream";}
 @Override public ParcelFileDescriptor openDocument(String id,String mode,CancellationSignal signal) throws FileNotFoundException {return ParcelFileDescriptor.open(file(id),ParcelFileDescriptor.parseMode(mode));}
 @Override public String createDocument(String parent,String mime,String name) throws FileNotFoundException {File target=new File(file(parent),name);if(target.exists())throw new FileNotFoundException("Existing test file");try{if(mime.equals(DocumentsContract.Document.MIME_TYPE_DIR))target.mkdirs();else target.createNewFile();return id(target);}catch(IOException error){throw new FileNotFoundException(error.getMessage());}}
 @Override public String renameDocument(String documentId,String name) throws FileNotFoundException {File original=file(documentId),target=new File(original.getParentFile(),name);if(target.exists()||!original.renameTo(target))throw new FileNotFoundException("Rename failed");return id(target);}
 @Override public void deleteDocument(String documentId) throws FileNotFoundException {delete(file(documentId));}
}
