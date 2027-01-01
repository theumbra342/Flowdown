package com.eren.yakinpaylasqr;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
public final class Pairing {
 public final String host,code; public final int port;
 public Pairing(String host,int port,String code){
  if(host==null||!host.matches("[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+")||port<1||port>65535||code==null||!code.matches("[0-9]{8}"))throw new IllegalArgumentException("Geçerli IP, port ve 8 haneli kod gerekli.");
  for(String p:host.split("\\."))if(p.length()>3||p.length()>1&&p.startsWith("0")||Integer.parseInt(p)>255)throw new IllegalArgumentException("Geçersiz IPv4 adresi.");
  this.host=host;this.port=port;this.code=code;
 }
 public static Pairing parse(String raw){
  try{if(raw==null||raw.length()>512)throw new Exception();URI uri=new URI(raw.trim());if(!"yakinpaylas".equals(uri.getScheme())||!"pair".equals(uri.getHost())||uri.getUserInfo()!=null||uri.getPort()!=-1||uri.getFragment()!=null||uri.getPath()!=null&&!uri.getPath().isEmpty()&&!uri.getPath().equals("/"))throw new Exception();
   Map<String,String> values=new HashMap<>();for(String field:uri.getRawQuery().split("&")){String[] pieces=field.split("=",2);if(pieces.length!=2||values.put(pieces[0],URLDecoder.decode(pieces[1],StandardCharsets.UTF_8.name()))!=null)throw new Exception();}
   if(values.size()!=4||!"1".equals(values.get("v"))||!values.containsKey("host")||!values.containsKey("port")||!values.containsKey("code")||!values.get("port").matches("[0-9]{1,5}"))throw new Exception();return new Pairing(values.get("host"),Integer.parseInt(values.get("port")),values.get("code"));
  }catch(Exception error){throw new IllegalArgumentException("Geçerli bir CloseShare kodu okut.");}
 }
}
