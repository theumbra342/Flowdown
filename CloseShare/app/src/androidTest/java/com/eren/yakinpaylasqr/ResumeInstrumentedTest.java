package com.eren.yakinpaylasqr;
import android.app.*;
import android.content.*;
import android.net.Uri;
import android.os.*;
import android.provider.DocumentsContract;
import androidx.test.platform.app.InstrumentationRegistry;
import org.junit.Test;
import static org.junit.Assert.*;
import java.io.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;

public class ResumeInstrumentedTest {
 final Instrumentation instrumentation=InstrumentationRegistry.getInstrumentation();final Context context=instrumentation.getTargetContext();
 void setup()throws Exception{context.startActivity(new Intent().setClassName("com.eren.yakinpaylasqr.test","com.eren.yakinpaylasqr.FixtureBootstrap").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));Thread.sleep(750);context.getContentResolver().call(Uri.parse("content://"+FixtureDocuments.AUTH),"reset",null,Bundle.EMPTY);}
 DocumentStore store(){return new DocumentStore(context.getContentResolver(),DocumentsContract.buildTreeDocumentUri(FixtureDocuments.AUTH,"incoming"));}
 Pairing pairing(){return new Pairing("127.0.0.1",47821,"00123456");}
 byte[] read(String name)throws Exception{try(InputStream input=context.getContentResolver().openInputStream(DocumentsContract.buildDocumentUri(FixtureDocuments.AUTH,"incoming/"+name));ByteArrayOutputStream out=new ByteArrayOutputStream()){byte[] b=new byte[8192];int n;while((n=input.read(b))!=-1)out.write(b,0,n);return out.toByteArray();}}
 interface Condition{boolean ready()throws Exception;}
 android.view.accessibility.AccessibilityNodeInfo node(String value,boolean editable){android.view.accessibility.AccessibilityNodeInfo root=instrumentation.getUiAutomation().getRootInActiveWindow();return find(root,value,editable);}
 android.view.accessibility.AccessibilityNodeInfo find(android.view.accessibility.AccessibilityNodeInfo node,String value,boolean editable){if(node==null)return null;if(editable?node.isEditable():value.equalsIgnoreCase(node.getText()==null?"":node.getText().toString()))return node;for(int i=0;i<node.getChildCount();i++){android.view.accessibility.AccessibilityNodeInfo child=find(node.getChild(i),value,editable);if(child!=null)return child;}return null;}
 void click(String label)throws Exception{android.util.Log.i("ProfileTest","Click: "+label);until(()->node(label,false)!=null);assertTrue(node(label,false).performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK));instrumentation.waitForIdleSync();}
 void until(Condition condition)throws Exception{long end=System.currentTimeMillis()+30000;while(System.currentTimeMillis()<end){if(condition.ready())return;Thread.sleep(40);}fail("Timed out");}
 @Test public void resumableFilesFoldersAndNetworkInterruptions()throws Exception{
  setup();File cache=new File(context.getFilesDir(),"resume-test");ResumeTransfer.clear(cache);AtomicReference<TransferClient> ref=new AtomicReference<>();CountDownLatch first=new CountDownLatch(1);AtomicBoolean once=new AtomicBoolean();TransferClient client=new TransferClient(pairing(),(n,d,t)->{if(d>=ResumeTransfer.CHUNK&&once.compareAndSet(false,true)){ref.get().setPaused(true);first.countDown();}},cache);ref.set(client);TransferClient.Listing listing=client.list();TransferClient.Entry file=listing.items.stream().filter(e->!e.folder).findFirst().get();ExecutorService worker=Executors.newSingleThreadExecutor();
  try{Future<?> result=worker.submit(()->{try{client.download(file,store().destination(false));}catch(Exception e){throw new RuntimeException(e);}});assertTrue(first.await(10,TimeUnit.SECONDS));Thread.sleep(300);assertFalse(result.isDone());client.setPaused(false);result.get(30,TimeUnit.SECONDS);byte[] b=read("pc.bin");assertEquals(3*1024*1024+7,b.length);for(byte value:b)assertEquals(73,value);
   TransferClient next=new TransferClient(pairing(),(n,d,t)->{},cache);TransferClient.Entry folder=listing.items.stream().filter(e->e.folder).findFirst().get();next.download(folder,store().destination(true));assertEquals("PC nested bytes",new String(read("Library/Alt/page.png"),java.nio.charset.StandardCharsets.UTF_8));
   byte[] outgoing=new byte[ResumeTransfer.CHUNK+323];Arrays.fill(outgoing,(byte)58);next.upload(new TransferClient.Entry("resume-tablet.bin",outgoing.length,false,()->new ByteArrayInputStream(outgoing)));List<TransferClient.Entry> entries=new ArrayList<>();entries.add(new TransferClient.Entry("Alt/Empty",0,true,null));entries.add(new TransferClient.Entry("Alt/data.bin",outgoing.length,false,()->new ByteArrayInputStream(outgoing)));entries.add(new TransferClient.Entry("zero.txt",0,false,()->new ByteArrayInputStream(new byte[0])));next.uploadFolder("ResumeFolder",entries);
   assertEquals(0,Objects.requireNonNull(cache.listFiles()).length);
  }finally{client.cancel();worker.shutdownNow();}
 }
 @Test public void serviceSurvivesActivityDestructionAndScreenOffWithNotificationControls()throws Exception{
  setup();MainActivity activity=(MainActivity)instrumentation.startActivitySync(new Intent(context,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));TransferClient fetch=new TransferClient(pairing(),(n,d,t)->{});TransferClient.Entry entry=fetch.list().items.stream().filter(e->!e.folder).findFirst().get();Uri tree=DocumentsContract.buildTreeDocumentUri(FixtureDocuments.AUTH,"incoming");
  instrumentation.runOnMainSync(()->TransferService.launch(activity,"Arka plan testi",pairing(),(client,app)->client.download(entry,new DocumentStore(app.getContentResolver(),tree).destination(false))));until(()->TransferService.done>=ResumeTransfer.CHUNK);TransferService.action(context,"pause");until(()->TransferService.paused);long checkpoint=TransferService.done;Thread.sleep(400);assertTrue(TransferService.busy);assertEquals(checkpoint,TransferService.done);NotificationManager notifications=context.getSystemService(NotificationManager.class);assertTrue(notifications.getActiveNotifications().length>0);
  instrumentation.runOnMainSync(activity::finish);instrumentation.waitForIdleSync();assertTrue(TransferService.busy);android.service.notification.StatusBarNotification notification=Arrays.stream(notifications.getActiveNotifications()).filter(n->n.getId()==41).findFirst().get();assertEquals("Devam et",notification.getNotification().actions[0].title.toString());
  try(ParcelFileDescriptor ignored=instrumentation.getUiAutomation().executeShellCommand("input keyevent 223")){Thread.sleep(300);}notification.getNotification().actions[0].actionIntent.send();until(()->!TransferService.busy);assertEquals("Tamamlandı",TransferService.title);assertEquals(3*1024*1024+7,read("pc.bin").length);
  try(ParcelFileDescriptor ignored=instrumentation.getUiAutomation().executeShellCommand("input keyevent 224")){Thread.sleep(200);}
 }
 @Test public void profilesSaveRecallAndDeleteWithoutSavingSessionCode()throws Exception{
  setup();MainActivity activity=(MainActivity)instrumentation.startActivitySync(new Intent(context,MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));instrumentation.runOnMainSync(()->{activity.getPreferences(0).edit().remove("profiles").commit();activity.ip.setText("127.0.0.1");activity.port.setText("47821");activity.code.setText("00123456");activity.saveProfile();});until(()->node("",true)!=null);Bundle value=new Bundle();value.putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,"AkisTest");assertTrue(node("",true).performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT,value));click("Kaydet");until(()->activity.getPreferences(0).getString("profiles","[]").contains("AkisTest"));String saved=activity.getPreferences(0).getString("profiles","");assertFalse(saved.contains("00123456"));assertFalse(saved.contains("code"));instrumentation.runOnMainSync(activity::profiles);click("AkisTest · 127.0.0.1:47821");click("Bağlantıyı aç");assertEquals("127.0.0.1",activity.ip.getText().toString());assertEquals("",activity.code.getText().toString());instrumentation.runOnMainSync(activity::profiles);click("AkisTest · 127.0.0.1:47821");click("Profili sil");assertEquals("[]",activity.getPreferences(0).getString("profiles",""));instrumentation.runOnMainSync(activity::finish);
 }
}
