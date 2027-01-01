package com.eren.yakinpaylasqr;
import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.*;
import java.io.File;
import java.util.Set;
import java.util.concurrent.*;

/** Owns transfers independently of Activity lifetime. Starts only from user interaction. */
public final class TransferService extends Service {
 public interface Work{void run(TransferClient client,Context context)throws Exception;}
 interface Listener{void changed();}
 static final Set<Listener> listeners=new CopyOnWriteArraySet<>();
 static volatile boolean busy,paused;static volatile String title="Aktarıma hazır",detail="";static volatile long done,total;
 static Work pending;static Pairing pairing;static TransferService active;
 static synchronized void launch(Context context,String label,Pairing p,Work work){if(busy)throw new IllegalStateException("Önce mevcut aktarımı bitir.");pending=work;pairing=p;title=label;detail="Bağlantı hazırlanıyor…";done=total=0;busy=true;paused=false;try{context.startForegroundService(new Intent(context,TransferService.class));}catch(RuntimeException error){pending=null;busy=false;throw error;}}
 static void action(Context context,String action){context.startService(new Intent(context,TransferService.class).setAction(action));}
 final ExecutorService executor=Executors.newSingleThreadExecutor();final Handler handler=new Handler(Looper.getMainLooper());TransferClient client;PowerManager.WakeLock wake;WifiManager.WifiLock wifi;long last;
 static void emit(){for(Listener listener:listeners)listener.changed();}
 @Override public void onCreate(){super.onCreate();active=this;NotificationManager manager=getSystemService(NotificationManager.class);manager.createNotificationChannel(new NotificationChannel("transfer",Messages.show(this,"Dosya aktarımları"),NotificationManager.IMPORTANCE_LOW));wake=getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"YakinQR:transfer");WifiManager wm=(WifiManager)getApplicationContext().getSystemService(WIFI_SERVICE);if(wm!=null)wifi=wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF,"YakinQR:transfer");}
 PendingIntent action(String name,int id){return PendingIntent.getService(this,id,new Intent(this,TransferService.class).setAction(name),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);}
 Notification notification(){Notification.Builder builder=new Notification.Builder(this,"transfer").setSmallIcon(android.R.drawable.stat_sys_upload).setContentTitle(Messages.show(this,paused?"Aktarım duraklatıldı":title)).setContentText(Messages.show(this,detail)).setOnlyAlertOnce(true).setOngoing(busy).setContentIntent(PendingIntent.getActivity(this,0,new Intent(this,MainActivity.class),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE));if(busy)builder.setProgress(1000,total==0?0:(int)Math.min(1000,1000.0*done/total),total==0&&!paused).addAction(new Notification.Action.Builder(null,paused?Messages.show(this,"Devam et"):Messages.show(this,"Duraklat"),action(paused?"resume":"pause",1)).build()).addAction(new Notification.Action.Builder(null,Messages.show(this,"İptal et"),action("cancel",2)).build());return builder.build();}
 void locks(boolean enabled){if(enabled){if(!wake.isHeld())wake.acquire(6*60*60*1000L);if(wifi!=null&&!wifi.isHeld())wifi.acquire();}else{if(wake.isHeld())wake.release();if(wifi!=null&&wifi.isHeld())wifi.release();}}
 void update(){handler.post(()->{if(active==this){getSystemService(NotificationManager.class).notify(41,notification());emit();}});}
 @Override public int onStartCommand(Intent intent,int flags,int startId){String action=intent==null?null:intent.getAction();if(action!=null){if(client!=null){if(action.equals("cancel")){client.cancel();detail="İptal ediliyor…";}else{paused=action.equals("pause");client.setPaused(paused);locks(!paused);}}update();return START_NOT_STICKY;}
  Work work;Pairing p;synchronized(TransferService.class){work=pending;p=pairing;pending=null;pairing=null;}if(work==null){busy=false;stopSelf();return START_NOT_STICKY;}
  startForeground(41,notification(),ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);locks(true);client=new TransferClient(p,(name,d,t)->{if(t!=0||d!=0){done=d;total=t;}detail=name+" · "+MainActivity.size(done)+" / "+MainActivity.size(total);long now=System.currentTimeMillis();if(now-last>200||d==t){last=now;update();}},new File(getFilesDir(),"resume"));emit();
  executor.execute(()->{try{work.run(client,getApplicationContext());title="Tamamlandı";detail="Aktarım doğrulandı ve dosyalar kaydedildi.";}catch(Exception error){title=client.isCancelled()?"İptal edildi":"Aktarım bekliyor";detail=client.isCancelled()?"Yarım aktarım temizlendi.":(error.getMessage()==null?"Yarım aktarım korundu; aynı öğeyi yeniden seç.":error.getMessage());}finally{handler.post(()->{if(active!=this)return;busy=false;paused=false;locks(false);stopForeground(STOP_FOREGROUND_REMOVE);getSystemService(NotificationManager.class).notify(41,notification());emit();stopSelf();});}});return START_NOT_STICKY;
 }
 @Override public void onTimeout(int startId,int type){if(client!=null)client.suspend();title="Aktarım bekliyor";detail="Android arka plan süresi doldu. Yarım aktarım korundu; uygulamadan devam et.";busy=false;paused=false;locks(false);stopForeground(STOP_FOREGROUND_REMOVE);emit();stopSelf();}
 @Override public void onDestroy(){if(client!=null)client.suspend();executor.shutdownNow();locks(false);if(active==this){active=null;busy=false;emit();}super.onDestroy();}
 @Override public IBinder onBind(Intent intent){return null;}
}
