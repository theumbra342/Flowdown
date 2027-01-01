// Persistent raw-frame bridge. RealESRGAN inference remains upstream BSD code.
#include "realesrgan.h"
#include <cstdio>
#include <cstdlib>
#include <algorithm>
#include <memory>
#include <thread>
#include <mutex>
#include <condition_variable>
#include <deque>
#include <map>
#include <vector>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#define MAIN wmain
using arg_t = wchar_t;
#else
#define MAIN main
using arg_t = char;
#endif
struct Frame { long id; std::vector<unsigned char> input; ncnn::Mat output; };
int MAIN(int argc, arg_t** argv) {
 try {
  if(argc!=9) { fprintf(stderr,"ARGS: width height scale tile gpu workers param bin\n");return 2; }
  const int w=std::stoi(argv[1]),h=std::stoi(argv[2]),scale=std::stoi(argv[3]),tile=std::stoi(argv[4]);
  int gpu=std::stoi(argv[5]),jobs=std::stoi(argv[6]);
  if(w<8||h<8||w>4096||h>4096||(scale!=2&&scale!=4)||tile<32||tile>256||jobs<0||jobs>4)return 2;
#ifdef _WIN32
  _setmode(_fileno(stdin),_O_BINARY);_setmode(_fileno(stdout),_O_BINARY);
#endif
  setvbuf(stdout,nullptr,_IOFBF,1024*1024);
  ncnn::create_gpu_instance();int count=ncnn::get_gpu_count();if(!count){fprintf(stderr,"ERROR no Vulkan GPU\n");return 3;}
  if(gpu<0){gpu=ncnn::get_default_gpu_index();for(int i=0;i<count;i++)if(ncnn::get_gpu_info(i).type()==0){gpu=i;break;}}
  if(gpu>=count){fprintf(stderr,"ERROR invalid GPU\n");return 3;}
  uint32_t budget=ncnn::get_gpu_device(gpu)->get_heap_budget();
  if(jobs==0)jobs=budget>=3000&&w*h<=2073600?2:1;
  jobs=std::max(1,std::min(jobs,(int)ncnn::get_gpu_info(gpu).compute_queue_count()));
  if(budget<1500)jobs=1;
  // Cap simultaneously retained RGB frames to approximately 384 MiB.
  const size_t framebytes=(size_t)w*h*3,outputbytes=framebytes*scale*scale;
  const int slots=std::max(1,std::min(jobs+1,(int)((384ull*1024*1024)/(framebytes+outputbytes))));
  jobs=std::min(jobs,slots);
  RealESRGAN engine(gpu,false);engine.scale=scale;engine.tilesize=tile;engine.prepadding=10;
  if(engine.load(argv[7],argv[8])){fprintf(stderr,"ERROR model load\n");return 4;}
  fprintf(stderr,"READY GPU %d %s | workers=%d | memory=%uMB | slots=%d\n",gpu,ncnn::get_gpu_info(gpu).device_name(),jobs,budget,slots);fflush(stderr);
  std::mutex mutex;std::condition_variable cv;std::deque<std::shared_ptr<Frame>> pending;std::map<long,std::shared_ptr<Frame>> done;
  bool eof=false,failed=false;int inflight=0;long total=0;
  auto error=[&](const char* text){std::lock_guard<std::mutex> lock(mutex);failed=true;fprintf(stderr,"ERROR %s\n",text);cv.notify_all();};
  std::thread reader([&]{
   try {long id=0;while(true){
    {std::unique_lock<std::mutex> lock(mutex);cv.wait(lock,[&]{return failed||inflight<slots;});if(failed)break;++inflight;}
    auto f=std::make_shared<Frame>();f->id=id;f->input.resize(framebytes);size_t got=0;
    while(got<framebytes){size_t n=fread(f->input.data()+got,1,framebytes-got,stdin);if(!n)break;got+=n;}
    if(!got){std::lock_guard<std::mutex> lock(mutex);--inflight;break;}
    if(got!=framebytes){error("incomplete input frame");break;}
    {std::lock_guard<std::mutex> lock(mutex);pending.push_back(f);total=++id;}cv.notify_all();
   }}catch(...){error("input allocation/read failure");}
   {std::lock_guard<std::mutex> lock(mutex);eof=true;}cv.notify_all();
  });
  std::vector<std::thread> workers;
  for(int i=0;i<jobs;i++)workers.emplace_back([&]{try{while(true){
   std::shared_ptr<Frame> f;
   {std::unique_lock<std::mutex> lock(mutex);cv.wait(lock,[&]{return failed||eof||!pending.empty();});if(failed||(eof&&pending.empty()))break;f=pending.front();pending.pop_front();}
   ncnn::Mat input(w,h,f->input.data(),(size_t)3,3);f->output.create(w*scale,h*scale,(size_t)3,3);
   if(f->output.empty()||engine.process(input,f->output)){error("GPU inference failed");break;}
   f->input.clear();f->input.shrink_to_fit();
   {std::lock_guard<std::mutex> lock(mutex);done.emplace(f->id,f);}cv.notify_all();
  }}catch(...){error("worker failure");}});
  long written=0;
  while(true){
   std::shared_ptr<Frame> f;
   {std::unique_lock<std::mutex> lock(mutex);cv.wait(lock,[&]{return failed||done.count(written)||(eof&&written==total);});if(failed||(eof&&written==total))break;f=done.at(written);done.erase(written);}
   if(fwrite(f->output.data,1,outputbytes,stdout)!=outputbytes||fflush(stdout)){error("output pipe closed");break;}
   ++written;fprintf(stderr,"FRAME %ld\n",written);fflush(stderr);
   {std::lock_guard<std::mutex> lock(mutex);--inflight;}cv.notify_all();
  }
  // On pipe/inference failure terminate immediately; blocked stdin must not hang joins.
  if(failed){fflush(stderr);std::_Exit(5);}
  reader.join();for(auto& worker:workers)worker.join();fprintf(stderr,"DONE %ld\n",written);fflush(stderr);
  return written?0:6;
 }catch(...){fprintf(stderr,"ERROR initialization failure\n");return 7;}
}
