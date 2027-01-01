//! Small WASM ABI around Brave's unmodified adblock-rust engine.
use adblock::{Engine, request::Request};
use std::cell::RefCell;
thread_local! {
    static ENGINE: RefCell<Option<Engine>> = const { RefCell::new(None) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}
#[no_mangle]
pub unsafe extern "C" fn free(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
}
fn bytes(ptr: *const u8, len: usize) -> &'static [u8] { unsafe { std::slice::from_raw_parts(ptr,len) } }
fn output(data: Vec<u8>) -> i32 { OUTPUT.with(|out| *out.borrow_mut()=data); 1 }
#[no_mangle]
pub extern "C" fn output_ptr() -> *const u8 { OUTPUT.with(|out|out.borrow().as_ptr()) }
#[no_mangle]
pub extern "C" fn output_len() -> usize { OUTPUT.with(|out|out.borrow().len()) }
#[no_mangle]
pub extern "C" fn build(ptr: *const u8, len: usize) -> i32 {
    let Ok(text)=std::str::from_utf8(bytes(ptr,len)) else {return -1};
    let engine=Engine::new_with_list_text(text);
    let data=engine.serialize(); ENGINE.with(|slot|*slot.borrow_mut()=Some(engine));output(data)
}
#[no_mangle]
pub extern "C" fn load(ptr: *const u8, len: usize) -> i32 {
    let mut engine=Engine::default();if engine.deserialize(bytes(ptr,len)).is_err(){return -1;}
    ENGINE.with(|slot|*slot.borrow_mut()=Some(engine));1
}
#[no_mangle]
pub extern "C" fn check(ptr: *const u8, len: usize) -> i32 {
    let Ok(args)=serde_json::from_slice::<Vec<String>>(bytes(ptr,len)) else {return -1};
    if args.len()!=4 {return -1;}
    let Ok(request)=Request::new(&args[0],&args[1],&args[2],&args[3]) else {return 0};
    ENGINE.with(|slot|slot.borrow().as_ref().map(|engine| i32::from(engine.check_network_request(&request).should_block())).unwrap_or(-1))
}
#[no_mangle]
pub extern "C" fn third_party(ptr: *const u8, len: usize) -> i32 {
    let Ok(args)=serde_json::from_slice::<Vec<String>>(bytes(ptr,len)) else {return -1};
    if args.len()!=2 {return -1;}
    Request::new(&args[0],&args[1],"other","GET")
        .map(|request|i32::from(request.is_third_party)).unwrap_or(1)
}
#[no_mangle]
pub extern "C" fn cosmetic(ptr: *const u8, len: usize) -> i32 {
    let Ok(args)=serde_json::from_slice::<serde_json::Value>(bytes(ptr,len)) else {return -1};
    let Some(url)=args["url"].as_str() else {return -1};
    let strings=|key:&str| args[key].as_array().map(|array|array.iter().filter_map(|v|v.as_str()).take(1500).map(String::from).collect::<Vec<_>>()).unwrap_or_default();
    ENGINE.with(|slot| {
        let slot=slot.borrow();let Some(engine)=slot.as_ref() else {return -1};
        let resources=engine.url_cosmetic_resources(url);let mut selectors=resources.hide_selectors.into_iter().collect::<Vec<_>>();
        if !resources.generichide {selectors.extend(engine.hidden_class_id_selectors(strings("classes"),strings("ids"),&resources.exceptions));}
        selectors.sort();selectors.dedup();selectors.truncate(4000);
        output(serde_json::to_vec(&selectors).unwrap_or_default())
    })
}
