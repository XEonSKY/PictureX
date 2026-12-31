//! PictureX 安装助手：NSIS 安装/卸载时按选项注册或清理文件类型关联、
//! 默认图片/视频查看器、系统 PATH，并清理旧版自研缩略图组件的注册。

#[path = "../setup.rs"]
mod setup;

use std::process::ExitCode;

use setup::{install, uninstall, InstallOptions};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let result = match (args.get(1).map(String::as_str), args.get(2)) {
        (Some("install"), Some(install_dir)) => {
            let flags: Vec<&str> = args.iter().skip(3).map(String::as_str).collect();
            let options = InstallOptions {
                image_default: flags.contains(&"--image-default"),
                video_default: flags.contains(&"--video-default"),
                add_path: flags.contains(&"--add-path"),
            };
            install(install_dir, options)
        }
        (Some("uninstall"), Some(install_dir)) => uninstall(install_dir),
        _ => Err(
            "用法：picturex-setup install <安装目录> [--image-default] [--video-default] [--add-path] | uninstall <安装目录>"
                .to_string(),
        ),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("picturex-setup: {error}");
            ExitCode::FAILURE
        }
    }
}
