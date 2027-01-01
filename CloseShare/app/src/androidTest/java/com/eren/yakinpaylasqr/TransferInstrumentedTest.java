package com.eren.yakinpaylasqr;
import android.content.*;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import static org.junit.Assert.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
public class TransferInstrumentedTest {
 final android.app.Instrumentation instrumentation=InstrumentationRegistry.getInstrumentation();final Context context=instrumentation.getTargetContext();final ContentResolver resolver=context.getContentResolver();final String auth=FixtureDocuments.AUTH;
 Uri doc(String id){return DocumentsContract.buildDocumentUri(auth,id);}Uri tree(String id){return DocumentsContract.buildTreeDocumentUri(auth,id);}
 byte[] read(String id) throws Exception {try(InputStream in=resolver.openInputStream(doc(id));ByteArrayOutputStream out=new ByteArrayOutputStream()){byte[] b=new byte[8192];int n;while((n=in.read(b))!=-1)out.write(b,0,n);return out.toByteArray();}}
 List<String> names() throws Exception {List<String> result=new ArrayList<>();try(Cursor c=resolver.query(DocumentsContract.buildChildDocumentsUri(auth,"incoming"),new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME},null,null,null)){while(c.moveToNext())result.add(c.getString(0));}return result;}
 @Test public void offlineQrRealProtocolSafAndTabletUi() throws Exception {
  context.startActivity(new Intent().setClassName("com.eren.yakinpaylasqr.test","com.eren.yakinpaylasqr.FixtureBootstrap").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));Thread.sleep(750);
  resolver.call(Uri.parse("content://"+auth),"reset",null,Bundle.EMPTY);Pairing pairing=new Pairing("127.0.0.1",47821,"00123456");TransferClient client=new TransferClient(pairing,(n,d,t)->{});TransferClient.Listing listing=client.list();assertTrue(listing.folders);assertEquals(2,listing.items.size());DocumentStore store=new DocumentStore(resolver,tree("incoming"));for(TransferClient.Entry e:listing.items)client.download(e,store.destination(e.folder));assertEquals(3*1024*1024+7,read("incoming/pc.bin").length);assertEquals("PC nested bytes",new String(read("incoming/Library/Alt/page.png"),StandardCharsets.UTF_8));assertTrue(names().contains("Library"));TransferClient.Entry file=listing.items.stream().filter(e->!e.folder).findFirst().get();client.download(file,store.destination(false));assertTrue(names().contains("pc (2).bin"));
  client.upload(DocumentStore.source(resolver,doc("outgoing/tablet.txt"),null));DocumentStore outgoing=new DocumentStore(resolver,tree("outgoing"));client.uploadFolder("TabletFolder",outgoing.sources(client));
  TransferClient corrupt=new TransferClient(new Pairing("127.0.0.1",47822,"00123456"),(n,d,t)->{});TransferClient.Entry bad=new TransferClient.Entry("bad.bin",4,false,null);bad.id="corrupt";try{corrupt.download(bad,store.destination(false));fail("Invalid hash accepted");}catch(IOException expected){assertTrue(expected.getMessage().contains("SHA-256"));}assertFalse(names().contains("bad.bin"));assertFalse(names().stream().anyMatch(n->n.startsWith(".yakinqr-")));
  CountDownLatch progress=new CountDownLatch(1);TransferClient slow=new TransferClient(new Pairing("127.0.0.1",47822,"00123456"),(n,d,t)->progress.countDown());TransferClient.Entry pending=new TransferClient.Entry("slow.bin",1000000,false,null);pending.id="slow";Thread transfer=new Thread(()->{try{slow.download(pending,store.destination(false));}catch(Exception expected){}});transfer.start();assertTrue(progress.await(5,TimeUnit.SECONDS));slow.cancel();transfer.join(5000);assertFalse(transfer.isAlive());assertFalse(names().contains("slow.bin"));assertFalse(names().stream().anyMatch(n->n.startsWith(".yakinqr-")));
  MainActivity activity=(MainActivity)instrumentation.startActivitySync(new Intent(context,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));String decoded=activity.decodeQrImage(doc("pairing.gif"));assertEquals(pairing.code,Pairing.parse(decoded).code);instrumentation.runOnMainSync(()->activity.applyPairing(decoded,true));long deadline=System.currentTimeMillis()+10000;while(activity.busy&&System.currentTimeMillis()<deadline)Thread.sleep(50);instrumentation.waitForIdleSync();assertFalse(activity.busy);assertEquals(2,activity.remote.size());assertTrue(activity.connection.getText().toString().startsWith("Bağlı"));assertEquals("00123456",activity.code.getText().toString());
  Bitmap screenshot=instrumentation.getUiAutomation().takeScreenshot();try(OutputStream out=new FileOutputStream(new File(context.getExternalFilesDir(null),"tablet-ui.png"))){screenshot.compress(Bitmap.CompressFormat.PNG,100,out);}screenshot.recycle();
 }
}
