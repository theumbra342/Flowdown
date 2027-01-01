package com.eren.yakinpaylasqr;
import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.hardware.Camera;
import android.os.Bundle;
import android.view.*;
import android.widget.*;
import com.google.zxing.*;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.util.*;

/** Fully offline QR scanner; camera frames never leave the device. */
@SuppressWarnings("deprecation")
public final class QrScanActivity extends Activity implements SurfaceHolder.Callback,Camera.PreviewCallback {
 private String ui(String en, String tr) {
     return getSharedPreferences("appearance", MODE_PRIVATE).getBoolean("turkish", false) ? tr : en;
 }

 private Camera camera;private SurfaceView preview;private TextView status;private boolean finished;private long lastFrame;
 @Override public void onCreate(Bundle state){super.onCreate(state);LinearLayout root=new LinearLayout(this);root.setOrientation(LinearLayout.VERTICAL);root.setBackgroundColor(Color.rgb(16,21,30));status=new TextView(this);status.setText(ui("Point the camera at the CloseShare QR code on your computer.", "Bilgisayardaki CloseShare kodunu kameraya göster."));status.setTextColor(Color.WHITE);status.setTextSize(18);status.setPadding(24,24,24,24);root.addView(status);preview=new SurfaceView(this);root.addView(preview,new LinearLayout.LayoutParams(-1,0,1));Button close=new Button(this);close.setText(ui("Cancel", "Vazgeç"));close.setOnClickListener(v->finish());root.addView(close);setContentView(root);preview.getHolder().addCallback(this);if(checkSelfPermission(Manifest.permission.CAMERA)!=PackageManager.PERMISSION_GRANTED)requestPermissions(new String[]{Manifest.permission.CAMERA},1);}
 @Override public void onRequestPermissionsResult(int request,String[] permissions,int[] results){super.onRequestPermissionsResult(request,permissions,results);if(request==1&&results.length>0&&results[0]==PackageManager.PERMISSION_GRANTED)open();else{status.setText(ui("Camera permission denied. Open a QR image or enter the IP and code.", "Kamera izni verilmedi. Ana ekranda QR görseli açabilir veya IP ve kod girebilirsin."));}}
 private void open(){if(camera!=null||finished||checkSelfPermission(Manifest.permission.CAMERA)!=PackageManager.PERMISSION_GRANTED||!preview.getHolder().getSurface().isValid())return;try{int id=0;Camera.CameraInfo info=new Camera.CameraInfo();for(int n=0;n<Camera.getNumberOfCameras();n++){Camera.getCameraInfo(n,info);if(info.facing==Camera.CameraInfo.CAMERA_FACING_BACK){id=n;break;}}Camera.getCameraInfo(id,info);camera=Camera.open(id);Camera.Parameters params=camera.getParameters();List<Camera.Size> sizes=params.getSupportedPreviewSizes();Camera.Size best=null;for(Camera.Size size:sizes)if(size.width<=1280&&(best==null||size.width*size.height>best.width*best.height))best=size;if(best!=null)params.setPreviewSize(best.width,best.height);List<String> focus=params.getSupportedFocusModes();if(focus!=null&&focus.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE))params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);camera.setParameters(params);
   int rotation=getWindowManager().getDefaultDisplay().getRotation(),degrees=rotation*90;camera.setDisplayOrientation(info.facing==Camera.CameraInfo.CAMERA_FACING_FRONT?(360-(info.orientation+degrees)%360)%360:(info.orientation-degrees+360)%360);camera.setPreviewDisplay(preview.getHolder());camera.setPreviewCallback(this);camera.startPreview();
  }catch(Exception error){release();status.setText(ui("Camera unavailable. Open a QR image from the home screen.", "Kamera açılamadı. Ana ekrandaki QR görseli aç seçeneğini kullanabilirsin."));}}
 @Override public void onPreviewFrame(byte[] data,Camera active){if(finished||System.currentTimeMillis()-lastFrame<250)return;lastFrame=System.currentTimeMillis();try{Camera.Size size=active.getParameters().getPreviewSize();PlanarYUVLuminanceSource source=new PlanarYUVLuminanceSource(data,size.width,size.height,0,0,size.width,size.height,false);Map<DecodeHintType,Object> hints=new EnumMap<>(DecodeHintType.class);hints.put(DecodeHintType.TRY_HARDER,true);Result result=new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(source)),hints);Pairing.parse(result.getText());finished=true;setResult(RESULT_OK,new Intent().putExtra("pairing",result.getText()));release();finish();}catch(NotFoundException ignored){}catch(Exception error){status.setText(ui("Scan a CloseShare pairing QR code.", "CloseShare kodunu okut. Bu kod eşleştirme bilgisi içermiyor."));}}
 private void release(){if(camera!=null){try{camera.setPreviewCallback(null);camera.stopPreview();}catch(RuntimeException ignored){}finally{camera.release();camera=null;}}}
 @Override public void surfaceCreated(SurfaceHolder holder){open();}
 @Override public void surfaceChanged(SurfaceHolder holder,int format,int width,int height){open();}
 @Override public void surfaceDestroyed(SurfaceHolder holder){release();}
 @Override public void onResume(){super.onResume();if(preview!=null)open();}
 @Override public void onPause(){release();super.onPause();}
}
