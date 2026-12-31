//! PictureX 安装助手：按安装选项注册文件类型关联、默认查看器与系统 PATH。
//!
//! 资源管理器缩略图交给 Windows 自带的缩略图处理器与系统扩展（HEIC/AVIF 等），
//! 不再注册自研 COM 组件；无缩略图或详细信息视图使用的兜底图标由 ProgID 的静态
//! `DefaultIcon` 指向随包的 fallback.ico（16823）/ video.ico（16825）。
//!
//! PATH 在注册表里按原样读取（不展开 `%SystemRoot%` 等变量）再写回，保持原值类型；
//! 不使用 NSIS 字符串拼接，避免长 PATH 被 8191 字符上限截断。

use windows::core::PCWSTR;
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, LPARAM, WPARAM};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteKeyW, RegDeleteTreeW, RegDeleteValueW, RegOpenKeyExW,
    RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ,
    KEY_WRITE, REG_DWORD, REG_EXPAND_SZ, REG_NONE, REG_OPTION_NON_VOLATILE, REG_SAM_FLAGS, REG_SZ,
    REG_VALUE_TYPE,
};
use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
use windows::Win32::UI::WindowsAndMessaging::{
    SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
};

/// 可选注册为 PictureX 默认查看器的图片扩展名。
pub const IMAGE_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "heic", "heif",
];

/// 可选注册为 PictureX 默认播放器的视频扩展名。
pub const VIDEO_EXTENSIONS: &[&str] = &["mp4", "mov", "webm", "mkv"];

/// 图片文件类型的 ProgID。
pub const IMAGE_PROGID: &str = "PictureX Image";

/// 视频文件类型的 ProgID。
pub const VIDEO_PROGID: &str = "PictureX Video";

/// 旧版自研缩略图组件的 CLSID（仅用于升级时清理历史注册）。
const LEGACY_PROVIDER_CLSID_TEXT: &str = "6E0F4C8A-1F2B-4E7D-9A3C-52B8D4E6F7A1";

/// 旧版缩略图处理器接口的 ShellEx GUID。
const LEGACY_THUMBNAIL_HANDLER_GUID: &str = "{E357FCCD-A995-4576-B01F-234630154E96}";

/// 系统环境变量所在的注册表项（机器级）。
const SYSTEM_ENVIRONMENT_KEY: &str = "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";

/// 环境变量值的最大长度（Windows 限制为 32767 个字符，含结尾 NUL）。
const MAX_ENV_VALUE_CHARS: usize = 32_766;

/// 安装后在 `SOFTWARE\Classes` 下使用的注册表根路径。
const MACHINE_CLASSES_KEY: &str = "SOFTWARE\\Classes";

/// 安装器设置根路径（HKLM，保存上次选择与恢复信息）。
const SETTINGS_KEY: &str = "SOFTWARE\\PictureX\\Installer";

/// 安装选项值路径（NSIS 自定义页在 customInit 时读取）。
const OPTIONS_KEY: &str = "SOFTWARE\\PictureX\\Installer\\Options";

/// 登记类型关联前各扩展名的原默认 ProgID。
const PREVIOUS_DEFAULTS_KEY: &str = "SOFTWARE\\PictureX\\Installer\\PreviousDefaults";

/// 当前用户各扩展名的 UserChoice 注册表根路径。
const USER_FILE_EXTS_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts";

/// 被覆盖前的 UserChoice 备份（HKCU，卸载时恢复）。
const USER_BACKUP_KEY: &str = "Software\\PictureX\\Installer\\UserChoiceBackup";

/// 安装时用户勾选的选项。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct InstallOptions {
    /// 是否将 PictureX 设为图片默认查看器。
    pub image_default: bool,
    /// 是否将 PictureX 设为视频默认播放器。
    pub video_default: bool,
    /// 是否将安装目录下的 `bin` 加入系统 PATH。
    pub add_path: bool,
}

/// 已打开的注册表键，离开作用域自动关闭。
struct OwnedKey(HKEY);

impl Drop for OwnedKey {
    fn drop(&mut self) {
        unsafe {
            let _ = RegCloseKey(self.0);
        }
    }
}

/// 编码为以 NUL 结尾的 UTF-16。
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/**
 * 打开注册表键。
 *
 * @param root 根键
 * @param path 相对路径
 * @param access 访问权限
 * @returns 键不存在时为 None
 */
fn open_key(
    root: HKEY,
    path: &str,
    access: REG_SAM_FLAGS,
) -> Result<Option<OwnedKey>, String> {
    let subkey = wide(path);
    let mut key = HKEY::default();
    let status = unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), 0, access, &mut key) };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if status != ERROR_SUCCESS {
        return Err(format!("打开注册表项 {path} 失败（错误码 {}）", status.0));
    }
    Ok(Some(OwnedKey(key)))
}

/**
 * 创建或打开注册表键。
 *
 * @param root 根键
 * @param path 相对路径
 * @returns 可读写的键
 */
fn create_key(root: HKEY, path: &str) -> Result<OwnedKey, String> {
    let subkey = wide(path);
    let mut key = HKEY::default();
    let status = unsafe {
        RegCreateKeyExW(
            root,
            PCWSTR(subkey.as_ptr()),
            0,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_READ | KEY_WRITE,
            None,
            &mut key,
            None,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(format!("创建注册表项 {path} 失败（错误码 {}）", status.0));
    }
    Ok(OwnedKey(key))
}

/**
 * 读取字符串值，保留原始内容与值类型。
 *
 * @param key 注册表键
 * @param name 值名；空字符串表示默认值
 * @returns 值不存在时为 None
 */
fn read_string(key: &OwnedKey, name: &str) -> Result<Option<(String, REG_VALUE_TYPE)>, String> {
    let name_wide = wide(name);
    let mut kind = REG_VALUE_TYPE(0);
    let mut bytes = 0u32;
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            PCWSTR(name_wide.as_ptr()),
            None,
            Some(&mut kind),
            None,
            Some(&mut bytes),
        )
    };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if status != ERROR_SUCCESS {
        return Err(format!("读取注册表值 {name} 失败（错误码 {}）", status.0));
    }
    if kind != REG_SZ && kind != REG_EXPAND_SZ {
        return Err(format!("注册表值 {name} 的类型 {} 不受支持", kind.0));
    }
    let mut buffer = vec![0u16; (bytes as usize).div_ceil(std::mem::size_of::<u16>())];
    if buffer.is_empty() {
        return Ok(Some((String::new(), kind)));
    }
    let mut written = bytes;
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            PCWSTR(name_wide.as_ptr()),
            None,
            Some(&mut kind),
            Some(buffer.as_mut_ptr().cast::<u8>()),
            Some(&mut written),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(format!("读取注册表值 {name} 失败（错误码 {}）", status.0));
    }
    let length = (written as usize / std::mem::size_of::<u16>()).min(buffer.len());
    let text = String::from_utf16_lossy(&buffer[..length]);
    Ok(Some((text.trim_end_matches('\0').to_string(), kind)))
}

/**
 * 写入以 NUL 结尾的字符串值。
 *
 * @param key 注册表键
 * @param name 值名；空字符串表示默认值
 * @param value 字符串内容
 * @param kind 值类型（REG_SZ / REG_EXPAND_SZ）
 * @returns 无
 */
fn set_string(key: &OwnedKey, name: &str, value: &str, kind: REG_VALUE_TYPE) -> Result<(), String> {
    let name_wide = wide(name);
    let data: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = unsafe {
        std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), data.len() * std::mem::size_of::<u16>())
    };
    let status = unsafe { RegSetValueExW(key.0, PCWSTR(name_wide.as_ptr()), 0, kind, Some(bytes)) };
    if status != ERROR_SUCCESS {
        return Err(format!("写入注册表值 {name} 失败（错误码 {}）", status.0));
    }
    Ok(())
}

/// 删除值；值不存在时忽略。
fn delete_value(key: &OwnedKey, name: &str) {
    let name_wide = wide(name);
    let _ = unsafe { RegDeleteValueW(key.0, PCWSTR(name_wide.as_ptr())) };
}

/**
 * 判断值是否存在（不限制值类型）。
 *
 * @param key 注册表键
 * @param name 值名
 * @returns 存在时为 true
 */
#[cfg(test)]
fn has_value(key: &OwnedKey, name: &str) -> bool {
    let name_wide = wide(name);
    let status = unsafe { RegQueryValueExW(key.0, PCWSTR(name_wide.as_ptr()), None, None, None, None) };
    status == ERROR_SUCCESS
}

/// 删除空键；键不存在或非空时忽略。
fn delete_key_if_empty(root: HKEY, path: &str) {
    let subkey = wide(path);
    let _ = unsafe { RegDeleteKeyW(root, PCWSTR(subkey.as_ptr())) };
}

/**
 * 读取 DWORD 值。
 *
 * @param key 注册表键
 * @param name 值名
 * @returns 值不存在时为 None
 */
fn read_dword(key: &OwnedKey, name: &str) -> Result<Option<u32>, String> {
    let name_wide = wide(name);
    let mut kind = REG_VALUE_TYPE(0);
    let mut bytes = [0u8; 4];
    let mut size = 4u32;
    let status = unsafe {
        RegQueryValueExW(
            key.0,
            PCWSTR(name_wide.as_ptr()),
            None,
            Some(&mut kind),
            Some(bytes.as_mut_ptr()),
            Some(&mut size),
        )
    };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if status != ERROR_SUCCESS {
        return Err(format!("读取注册表值 {name} 失败（错误码 {}）", status.0));
    }
    if kind != REG_DWORD || size != 4 {
        return Err(format!("注册表值 {name} 不是 DWORD"));
    }
    Ok(Some(u32::from_le_bytes(bytes)))
}

/**
 * 写入 DWORD 值。
 *
 * @param key 注册表键
 * @param name 值名
 * @param value 数值
 * @returns 无
 */
fn set_dword(key: &OwnedKey, name: &str, value: u32) -> Result<(), String> {
    let name_wide = wide(name);
    let status = unsafe {
        RegSetValueExW(
            key.0,
            PCWSTR(name_wide.as_ptr()),
            0,
            REG_DWORD,
            Some(&value.to_le_bytes()),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(format!("写入注册表值 {name} 失败（错误码 {}）", status.0));
    }
    Ok(())
}

/**
 * 写入无数据的 REG_NONE 值（OpenWithProgids 的约定格式）。
 *
 * @param key 注册表键
 * @param name 值名
 * @returns 无
 */
fn set_none(key: &OwnedKey, name: &str) -> Result<(), String> {
    let name_wide = wide(name);
    let status = unsafe { RegSetValueExW(key.0, PCWSTR(name_wide.as_ptr()), 0, REG_NONE, Some(&[])) };
    if status != ERROR_SUCCESS {
        return Err(format!("写入注册表值 {name} 失败（错误码 {}）", status.0));
    }
    Ok(())
}

/**
 * 比较两个 PATH 项是否指向同一目录（忽略大小写、空白、引号与结尾反斜杠）。
 *
 * @param left 左侧 PATH 项
 * @param right 右侧 PATH 项
 * @returns 是否相同
 */
fn same_path_entry(left: &str, right: &str) -> bool {
    fn normalize(value: &str) -> String {
        let mut text = value.trim();
        if text.len() >= 2 && text.starts_with('"') && text.ends_with('"') {
            text = &text[1..text.len() - 1];
        }
        text.trim_end_matches('\\').trim().to_string()
    }
    let normalized = normalize(right);
    !normalized.is_empty() && normalize(left).eq_ignore_ascii_case(&normalized)
}

/**
 * 把目录追加到 PATH 字符串；已存在时返回 None。
 *
 * @param raw 原 PATH 字符串
 * @param dir 要加入的目录
 * @returns 新 PATH 字符串；无需修改时为 None
 */
pub fn add_path_entry(raw: &str, dir: &str) -> Option<String> {
    if raw.split(';').any(|entry| same_path_entry(entry, dir)) {
        return None;
    }
    if raw.is_empty() {
        return Some(dir.to_string());
    }
    if raw.ends_with(';') {
        return Some(format!("{raw}{dir}"));
    }
    Some(format!("{raw};{dir}"))
}

/**
 * 从 PATH 字符串移除所有指向该目录的项；不存在时返回 None。
 *
 * @param raw 原 PATH 字符串
 * @param dir 要移除的目录
 * @returns 新 PATH 字符串；无需修改时为 None
 */
pub fn remove_path_entry(raw: &str, dir: &str) -> Option<String> {
    let entries: Vec<&str> = raw.split(';').collect();
    let kept: Vec<&str> = entries
        .iter()
        .copied()
        .filter(|entry| !same_path_entry(entry, dir))
        .collect();
    if kept.len() == entries.len() {
        return None;
    }
    Some(kept.join(";"))
}

/// 通知资源管理器与其它顶层窗口环境变量已变化。
fn broadcast_environment_change() {
    let message = wide("Environment");
    unsafe {
        let _ = SendMessageTimeoutW(
            HWND_BROADCAST,
            WM_SETTINGCHANGE,
            WPARAM(0),
            LPARAM(message.as_ptr() as isize),
            SMTO_ABORTIFHUNG,
            5_000,
            None,
        );
    }
}

/**
 * 向机器级 PATH 加入或移除目录。
 *
 * @param root 注册表根键
 * @param environment_key 环境变量注册表项
 * @param dir 要加入或移除的目录
 * @param add true 为加入，false 为移除
 * @param notify 是否广播环境变更
 * @returns PATH 是否被修改
 */
fn update_path_at(
    root: HKEY,
    environment_key: &str,
    dir: &str,
    add: bool,
    notify: bool,
) -> Result<bool, String> {
    let key = open_key(root, environment_key, KEY_READ | KEY_WRITE)?
        .ok_or_else(|| format!("找不到环境注册表项 {environment_key}"))?;
    let (raw, kind) = match read_string(&key, "Path")? {
        Some((value, kind)) if kind == REG_EXPAND_SZ || kind == REG_SZ => (value, kind),
        Some((_, kind)) => return Err(format!("PATH 的值类型 {} 不受支持", kind.0)),
        None => (String::new(), REG_EXPAND_SZ),
    };
    let updated = if add {
        add_path_entry(&raw, dir)
    } else {
        remove_path_entry(&raw, dir)
    };
    let Some(updated) = updated else {
        return Ok(false);
    };
    if updated.chars().count() > MAX_ENV_VALUE_CHARS {
        return Err("系统 PATH 过长，未修改".to_string());
    }
    set_string(&key, "Path", &updated, kind)?;
    if notify {
        broadcast_environment_change();
    }
    Ok(true)
}

/**
 * 清理旧版自研缩略图/图标组件的注册并恢复原有处理器。
 *
 * 旧版本把 `.ext\ShellEx\{E357...}`（及测试期的 IconHandler）指向我们的 CLSID，
 * 并在此前的 `PreviousHandlers` 子键保存原值。现在缩略图交给系统处理器，
 * 安装与卸载时都需要把这部分历史注册还原，避免继续调用已不再分发的 DLL。
 *
 * @param root 注册表根键
 * @param classes_key `Classes` 根路径
 * @returns 无
 */
fn cleanup_legacy_handlers_at(root: HKEY, classes_key: &str) -> Result<(), String> {
    let mut errors = Vec::new();
    for extension in IMAGE_EXTENSIONS.iter().chain(VIDEO_EXTENSIONS.iter()) {
        for (handler_key, saved_subkey) in [
            (LEGACY_THUMBNAIL_HANDLER_GUID, "PreviousHandlers"),
            ("IconHandler", "PreviousIconHandlers"),
        ] {
            let handler_path =
                format!("{classes_key}\\.{extension}\\ShellEx\\{handler_key}");
            let result = (|| -> Result<(), String> {
                let Some(handler) = open_key(root, &handler_path, KEY_READ | KEY_WRITE)? else {
                    return Ok(());
                };
                let current = read_string(&handler, "")?.map(|(value, _)| value.trim().to_string());
                let is_legacy = current.as_deref().is_some_and(|value| {
                    value.eq_ignore_ascii_case(&format!("{{{LEGACY_PROVIDER_CLSID_TEXT}}}"))
                });
                if !is_legacy {
                    return Ok(());
                }
                let saved_path = format!(
                    "{classes_key}\\CLSID\\{{{LEGACY_PROVIDER_CLSID_TEXT}}}\\{saved_subkey}"
                );
                let previous = match open_key(root, &saved_path, KEY_READ)? {
                    Some(saved) => read_string(&saved, &format!(".{extension}"))?
                        .map(|(value, _)| value.trim().to_string())
                        .filter(|value| {
                            !value.is_empty()
                                && !value.eq_ignore_ascii_case(&format!(
                                    "{{{LEGACY_PROVIDER_CLSID_TEXT}}}"
                                ))
                        }),
                    None => None,
                };
                match previous {
                    Some(previous) => set_string(&handler, "", &previous, REG_SZ)?,
                    None => {
                        delete_value(&handler, "");
                        drop(handler);
                        delete_key_if_empty(root, &handler_path);
                    }
                }
                Ok(())
            })();
            if let Err(error) = result {
                errors.push(error);
            }
        }
        delete_key_if_empty(root, &format!("{classes_key}\\.{extension}\\ShellEx"));
    }
    let subkey = wide(&format!(
        "{classes_key}\\CLSID\\{{{LEGACY_PROVIDER_CLSID_TEXT}}}"
    ));
    let status = unsafe { RegDeleteTreeW(root, PCWSTR(subkey.as_ptr())) };
    if status != ERROR_SUCCESS && status != ERROR_FILE_NOT_FOUND {
        errors.push(format!("清理旧版缩略图组件注册失败（错误码 {}）", status.0));
    }
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

/**
 * 读取某个扩展名键的默认值。
 *
 * @param root 注册表根键
 * @param extensions_key 扩展名所在的 Classes 根路径
 * @param extension 扩展名（不含点）
 * @returns 默认值文本；不存在时为 None
 */
fn read_extension_default(
    root: HKEY,
    extensions_key: &str,
    extension: &str,
) -> Result<Option<String>, String> {
    let Some(key) = open_key(root, &format!("{extensions_key}\\.{extension}"), KEY_READ)? else {
        return Ok(None);
    };
    Ok(read_string(&key, "")?
        .map(|(value, _)| value.trim().to_string())
        .filter(|value| !value.is_empty()))
}

/**
 * 记录登记类型关联之前的原 ProgID；原本没有默认值时清除旧记录。
 *
 * @param root 注册表根键
 * @param previous_key 记录原默认值的路径
 * @param extension 扩展名（不含点）
 * @param previous 原默认 ProgID
 * @returns 无
 */
fn save_previous_default(
    root: HKEY,
    previous_key: &str,
    extension: &str,
    previous: Option<&str>,
) -> Result<(), String> {
    let saved = create_key(root, previous_key)?;
    let name = format!(".{extension}");
    match previous.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => set_string(&saved, &name, value, REG_SZ),
        None => {
            delete_value(&saved, &name);
            Ok(())
        }
    }
}

/**
 * 读取为某扩展名记录的原默认 ProgID。
 *
 * @param root 注册表根键
 * @param previous_key 记录路径
 * @param extension 扩展名（不含点）
 * @returns 原默认 ProgID；没有记录时为 None
 */
fn read_previous_default(
    root: HKEY,
    previous_key: &str,
    extension: &str,
) -> Result<Option<String>, String> {
    let Some(saved) = open_key(root, previous_key, KEY_READ)? else {
        return Ok(None);
    };
    Ok(read_string(&saved, &format!(".{extension}"))?
        .map(|(value, _)| value.trim().to_string())
        .filter(|value| !value.is_empty()))
}

/// 删除某扩展名的原默认 ProgID 记录；不存在时忽略。
fn delete_previous_default(root: HKEY, previous_key: &str, extension: &str) {
    if let Ok(Some(saved)) = open_key(root, previous_key, KEY_READ | KEY_WRITE) {
        delete_value(&saved, &format!(".{extension}"));
    }
}

/**
 * 在把 PictureX 设为默认前，备份并移除该用户的 UserChoice。
 *
 * Windows 10/11 由 UserChoice 决定默认程序，只改 Classes 默认值不会生效。
 * 只在尚未备份时记录原选择，重复安装不会覆盖首次备份。
 *
 * @param user_hive 用户根键
 * @param file_exts_root 当前用户的 FileExts 路径
 * @param backup_root UserChoice 备份路径
 * @param extension 扩展名（不含点）
 * @param our_progid PictureX 的 ProgID
 * @returns 无
 */
fn backup_and_remove_user_choice(
    user_hive: HKEY,
    file_exts_root: &str,
    backup_root: &str,
    extension: &str,
    our_progid: &str,
) -> Result<(), String> {
    let user_choice_path = format!("{file_exts_root}\\.{extension}\\UserChoice");
    let Some(user_choice) = open_key(user_hive, &user_choice_path, KEY_READ)? else {
        return Ok(());
    };
    let prog_id = read_string(&user_choice, "ProgId")?
        .map(|(value, _)| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let hash = read_string(&user_choice, "Hash")?
        .map(|(value, _)| value)
        .unwrap_or_default();
    let Some(prog_id) = prog_id else {
        return Ok(());
    };
    if prog_id.eq_ignore_ascii_case(our_progid) {
        return Ok(());
    }
    let backup_path = format!("{backup_root}\\.{extension}");
    if open_key(user_hive, &backup_path, KEY_READ)?.is_none() {
        let backup = create_key(user_hive, &backup_path)?;
        set_string(&backup, "ProgId", &prog_id, REG_SZ)?;
        if !hash.is_empty() {
            set_string(&backup, "Hash", &hash, REG_SZ)?;
        }
    }
    drop(user_choice);
    let subkey = wide(&user_choice_path);
    let status = unsafe { RegDeleteTreeW(user_hive, PCWSTR(subkey.as_ptr())) };
    if status != ERROR_SUCCESS && status != ERROR_FILE_NOT_FOUND {
        return Err(format!(
            "清理 .{extension} 的 UserChoice 失败（错误码 {}）",
            status.0
        ));
    }
    Ok(())
}

/**
 * 用户没有另选默认程序时，恢复安装前的 UserChoice 备份。
 *
 * @param user_hive 用户根键
 * @param file_exts_root 当前用户的 FileExts 路径
 * @param backup_root UserChoice 备份路径
 * @param extension 扩展名（不含点）
 * @param our_progid PictureX 的 ProgID
 * @returns 无
 */
fn restore_user_choice_if_needed(
    user_hive: HKEY,
    file_exts_root: &str,
    backup_root: &str,
    extension: &str,
    our_progid: &str,
) -> Result<(), String> {
    let backup_path = format!("{backup_root}\\.{extension}");
    let Some(backup) = open_key(user_hive, &backup_path, KEY_READ)? else {
        return Ok(());
    };
    let prog_id = read_string(&backup, "ProgId")?
        .map(|(value, _)| value.trim().to_string())
        .unwrap_or_default();
    let hash = read_string(&backup, "Hash")?
        .map(|(value, _)| value)
        .unwrap_or_default();
    drop(backup);
    let user_choice_path = format!("{file_exts_root}\\.{extension}\\UserChoice");
    let current_prog_id = match open_key(user_hive, &user_choice_path, KEY_READ)? {
        Some(key) => read_string(&key, "ProgId")?.map(|(value, _)| value.trim().to_string()),
        None => None,
    };
    let can_restore = match &current_prog_id {
        None => true,
        Some(value) => value.eq_ignore_ascii_case(our_progid),
    };
    if can_restore && !prog_id.is_empty() {
        let key = create_key(user_hive, &user_choice_path)?;
        set_string(&key, "ProgId", &prog_id, REG_SZ)?;
        if !hash.is_empty() {
            set_string(&key, "Hash", &hash, REG_SZ)?;
        }
    }
    let subkey = wide(&backup_path);
    let _ = unsafe { RegDeleteTreeW(user_hive, PCWSTR(subkey.as_ptr())) };
    Ok(())
}

/**
 * 登记类型关联：把 `.ext` 的默认 ProgID 指向 PictureX 并保存原值。
 *
 * 这一步与「设为默认查看器」选项无关：资源管理器的类型名与静态兜底图标
 * 都按该 ProgID 解析；是否真正作为双击默认程序由 UserChoice 选项控制。
 *
 * @param root 注册表根键
 * @param classes_key `Classes` 根路径
 * @param previous_key 原默认 ProgID 记录路径
 * @param extensions 扩展名列表（不含点）
 * @param prog_id PictureX 的 ProgID
 * @returns 无
 */
fn ensure_type_associations_at(
    root: HKEY,
    classes_key: &str,
    previous_key: &str,
    extensions: &[&str],
    prog_id: &str,
) -> Result<(), String> {
    for extension in extensions {
        let current = read_extension_default(root, classes_key, extension)?;
        if current
            .as_deref()
            .is_some_and(|value| value.eq_ignore_ascii_case(prog_id))
        {
            continue;
        }
        let key = create_key(root, &format!("{classes_key}\\.{extension}"))?;
        save_previous_default(root, previous_key, extension, current.as_deref())?;
        set_string(&key, "", prog_id, REG_SZ)?;
    }
    Ok(())
}

/**
 * 按选项设置或撤销一组扩展名的用户默认程序（UserChoice）。
 *
 * 启用时备份并移除 UserChoice，让 Windows 采用类型关联指向的 PictureX；
 * 关闭时仅在用户没有另选默认程序的情况下恢复安装前的 UserChoice 备份。
 *
 * @param user_hive 用户根键
 * @param file_exts_root 用户 FileExts 根路径
 * @param backup_root UserChoice 备份路径
 * @param extensions 扩展名列表（不含点）
 * @param prog_id PictureX 的 ProgID
 * @param enable 是否设为默认
 * @param notify 是否通知 Shell 刷新关联
 * @returns 无
 */
fn apply_user_choice_at(
    user_hive: HKEY,
    file_exts_root: &str,
    backup_root: &str,
    extensions: &[&str],
    prog_id: &str,
    enable: bool,
    notify: bool,
) -> Result<(), String> {
    for extension in extensions {
        if enable {
            backup_and_remove_user_choice(
                user_hive,
                file_exts_root,
                backup_root,
                extension,
                prog_id,
            )?;
        } else {
            restore_user_choice_if_needed(
                user_hive,
                file_exts_root,
                backup_root,
                extension,
                prog_id,
            )?;
        }
    }
    if notify {
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    }
    Ok(())
}

/**
 * 撤销类型关联：只在扩展名仍指向 PictureX 时恢复原默认 ProgID 与 UserChoice 备份。
 *
 * @param root 注册表根键
 * @param classes_key `Classes` 根路径
 * @param previous_key 原默认 ProgID 记录路径
 * @param user_hive 用户根键
 * @param file_exts_root 用户 FileExts 根路径
 * @param backup_root UserChoice 备份路径
 * @param extensions 扩展名列表（不含点）
 * @param prog_id PictureX 的 ProgID
 * @param notify 是否通知 Shell 刷新关联
 * @returns 无
 */
fn restore_type_associations_at(
    root: HKEY,
    classes_key: &str,
    previous_key: &str,
    user_hive: HKEY,
    file_exts_root: &str,
    backup_root: &str,
    extensions: &[&str],
    prog_id: &str,
    notify: bool,
) -> Result<(), String> {
    for extension in extensions {
        let current = read_extension_default(root, classes_key, extension)?;
        if current
            .as_deref()
            .is_some_and(|value| value.eq_ignore_ascii_case(prog_id))
        {
            let previous = read_previous_default(root, previous_key, extension)?;
            let key = create_key(root, &format!("{classes_key}\\.{extension}"))?;
            match previous {
                Some(value) if !value.eq_ignore_ascii_case(prog_id) => {
                    set_string(&key, "", &value, REG_SZ)?;
                }
                _ => delete_value(&key, ""),
            }
            delete_previous_default(root, previous_key, extension);
        }
        restore_user_choice_if_needed(
            user_hive,
            file_exts_root,
            backup_root,
            extension,
            prog_id,
        )?;
    }
    if notify {
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    }
    Ok(())
}

/**
 * 注册资料文件类型（ProgID）与「打开方式」列表。
 *
 * ProgID 默认值写空串，让资源管理器类型列回退到系统本地化的「`<扩展名> 文件`」；
 * DefaultIcon 指向随包的静态 ico，缩略图生成全部交给系统处理器/系统扩展。
 *
 * @param root 注册表根键
 * @param classes_key `Classes` 根路径
 * @param executable 主程序路径
 * @param image_icon 图片兜底图标路径
 * @param video_icon 视频兜底图标路径
 * @returns 无
 */
fn register_file_classes_at(
    root: HKEY,
    classes_key: &str,
    executable: &str,
    image_icon: &str,
    video_icon: &str,
) -> Result<(), String> {
    for (prog_id, extensions, icon_path) in [
        (IMAGE_PROGID, IMAGE_EXTENSIONS, image_icon),
        (VIDEO_PROGID, VIDEO_EXTENSIONS, video_icon),
    ] {
        let prog_key_path = format!("{classes_key}\\{prog_id}");
        let prog_key = create_key(root, &prog_key_path)?;
        set_string(&prog_key, "", "", REG_SZ)?;
        let icon = create_key(root, &format!("{prog_key_path}\\DefaultIcon"))?;
        set_string(&icon, "", &format!("{icon_path},0"), REG_SZ)?;
        let shell = create_key(root, &format!("{prog_key_path}\\shell"))?;
        set_string(&shell, "", "open", REG_SZ)?;
        let open = create_key(root, &format!("{prog_key_path}\\shell\\open"))?;
        set_string(&open, "", "Open with PictureX", REG_SZ)?;
        let command = create_key(root, &format!("{prog_key_path}\\shell\\open\\command"))?;
        set_string(&command, "", &format!("\"{executable}\" \"%1\""), REG_SZ)?;
        for extension in extensions {
            let open_with = create_key(
                root,
                &format!("{classes_key}\\.{extension}\\OpenWithProgids"),
            )?;
            set_none(&open_with, prog_id)?;
        }
    }
    Ok(())
}

/**
 * 卸载时撤销 PictureX 登记的类型关联、OpenWithProgids 与 ProgID。
 *
 * @param root 注册表根键
 * @param classes_key `Classes` 根路径
 * @param user_hive 用户根键
 * @param file_exts_root 用户 FileExts 根路径
 * @param backup_root UserChoice 备份路径
 * @param previous_key 原默认 ProgID 记录路径
 * @returns 无
 */
fn unregister_file_classes_at(
    root: HKEY,
    classes_key: &str,
    user_hive: HKEY,
    file_exts_root: &str,
    backup_root: &str,
    previous_key: &str,
) -> Result<(), String> {
    let mut errors = Vec::new();
    for (prog_id, extensions) in [
        (IMAGE_PROGID, IMAGE_EXTENSIONS),
        (VIDEO_PROGID, VIDEO_EXTENSIONS),
    ] {
        if let Err(error) = restore_type_associations_at(
            root,
            classes_key,
            previous_key,
            user_hive,
            file_exts_root,
            backup_root,
            extensions,
            prog_id,
            false,
        ) {
            errors.push(error);
        }
        for extension in extensions {
            if let Ok(Some(open_with)) = open_key(
                root,
                &format!("{classes_key}\\.{extension}\\OpenWithProgids"),
                KEY_READ | KEY_WRITE,
            ) {
                delete_value(&open_with, prog_id);
            }
        }
        let subkey = wide(&format!("{classes_key}\\{prog_id}"));
        let status = unsafe { RegDeleteTreeW(root, PCWSTR(subkey.as_ptr())) };
        if status != ERROR_SUCCESS && status != ERROR_FILE_NOT_FOUND {
            errors.push(format!("清理文件关联 {prog_id} 失败（错误码 {}）", status.0));
        }
    }
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

/**
 * 保存安装选项，供静默更新沿用与卸载时判断 PATH 是否由安装器加入。
 *
 * @param root 注册表根键
 * @param options_key 选项路径
 * @param options 用户勾选的选项
 * @param path_added PATH 条目是否由本安装器实际追加
 * @returns 无
 */
fn write_install_options(
    root: HKEY,
    options_key: &str,
    options: InstallOptions,
    path_added: bool,
) -> Result<(), String> {
    let key = create_key(root, options_key)?;
    set_dword(&key, "ImageDefault", u32::from(options.image_default))?;
    set_dword(&key, "VideoDefault", u32::from(options.video_default))?;
    set_dword(&key, "AddToPath", u32::from(options.add_path))?;
    set_dword(&key, "PathAdded", u32::from(path_added))?;
    Ok(())
}

/**
 * 读取上次安装选项与 PATH 记录。
 *
 * @param root 注册表根键
 * @param options_key 选项路径
 * @returns 选项与 PATH 追加记录；不存在时为 None
 */
fn read_install_options(
    root: HKEY,
    options_key: &str,
) -> Result<Option<(InstallOptions, bool)>, String> {
    let Some(key) = open_key(root, options_key, KEY_READ)? else {
        return Ok(None);
    };
    let options = InstallOptions {
        image_default: read_dword(&key, "ImageDefault")?.unwrap_or(0) != 0,
        video_default: read_dword(&key, "VideoDefault")?.unwrap_or(0) != 0,
        add_path: read_dword(&key, "AddToPath")?.unwrap_or(0) != 0,
    };
    let path_added = read_dword(&key, "PathAdded")?.unwrap_or(0) != 0;
    Ok(Some((options, path_added)))
}

/**
 * 安装时调用的注册入口。
 *
 * @param install_dir 安装目录（`$INSTDIR`）
 * @param options 安装选项；默认全部关闭
 * @returns 无
 */
pub fn install(install_dir: &str, options: InstallOptions) -> Result<(), String> {
    let trimmed = install_dir.trim_end_matches(['\\', '/']);
    let icon_dir = format!("{trimmed}\\resources\\thumbnail");
    let image_icon = format!("{icon_dir}\\fallback.ico");
    let video_icon = format!("{icon_dir}\\video.ico");
    for icon in [&image_icon, &video_icon] {
        if !std::path::Path::new(icon).is_file() {
            return Err(format!("找不到兜底图标：{icon}"));
        }
    }
    let executable = format!("{trimmed}\\picturex.exe");
    let bin_dir = format!("{trimmed}\\bin");
    let mut errors = Vec::new();
    if let Err(error) = cleanup_legacy_handlers_at(HKEY_LOCAL_MACHINE, MACHINE_CLASSES_KEY) {
        errors.push(error);
    }
    match register_file_classes_at(
        HKEY_LOCAL_MACHINE,
        MACHINE_CLASSES_KEY,
        &executable,
        &image_icon,
        &video_icon,
    ) {
        Ok(()) => {
            for (enable, extensions, prog_id) in [
                (options.image_default, IMAGE_EXTENSIONS, IMAGE_PROGID),
                (options.video_default, VIDEO_EXTENSIONS, VIDEO_PROGID),
            ] {
                if let Err(error) = ensure_type_associations_at(
                    HKEY_LOCAL_MACHINE,
                    MACHINE_CLASSES_KEY,
                    PREVIOUS_DEFAULTS_KEY,
                    extensions,
                    prog_id,
                ) {
                    errors.push(error);
                }
                if let Err(error) = apply_user_choice_at(
                    HKEY_CURRENT_USER,
                    USER_FILE_EXTS_KEY,
                    USER_BACKUP_KEY,
                    extensions,
                    prog_id,
                    enable,
                    true,
                ) {
                    errors.push(error);
                }
            }
        }
        Err(error) => errors.push(error),
    }
    let previous_path_added = read_install_options(HKEY_LOCAL_MACHINE, OPTIONS_KEY)
        .ok()
        .flatten()
        .is_some_and(|(_, added)| added);
    let mut path_added = previous_path_added;
    if options.add_path {
        match update_path_at(
            HKEY_LOCAL_MACHINE,
            SYSTEM_ENVIRONMENT_KEY,
            &bin_dir,
            true,
            true,
        ) {
            Ok(changed) => {
                if changed {
                    path_added = true;
                }
            }
            Err(error) => errors.push(error),
        }
    } else if previous_path_added {
        match update_path_at(
            HKEY_LOCAL_MACHINE,
            SYSTEM_ENVIRONMENT_KEY,
            &bin_dir,
            false,
            true,
        ) {
            Ok(_) => path_added = false,
            Err(error) => errors.push(error),
        }
    }
    if let Err(error) =
        write_install_options(HKEY_LOCAL_MACHINE, OPTIONS_KEY, options, path_added)
    {
        errors.push(error);
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

/**
 * 卸载时调用的清理入口。
 *
 * @param install_dir 安装目录（`$INSTDIR`）
 * @returns 无
 */
pub fn uninstall(install_dir: &str) -> Result<(), String> {
    let trimmed = install_dir.trim_end_matches(['\\', '/']);
    let bin_dir = format!("{trimmed}\\bin");
    let mut errors = Vec::new();
    let saved_options = read_install_options(HKEY_LOCAL_MACHINE, OPTIONS_KEY).ok().flatten();
    if let Err(error) = cleanup_legacy_handlers_at(HKEY_LOCAL_MACHINE, MACHINE_CLASSES_KEY) {
        errors.push(error);
    }
    if let Err(error) = unregister_file_classes_at(
        HKEY_LOCAL_MACHINE,
        MACHINE_CLASSES_KEY,
        HKEY_CURRENT_USER,
        USER_FILE_EXTS_KEY,
        USER_BACKUP_KEY,
        PREVIOUS_DEFAULTS_KEY,
    ) {
        errors.push(error);
    }
    // 旧版本（没有选项记录）总是加入过 PATH，卸载时沿用删除逻辑；
    // 新版只在安装器确实追加了该条目时才移除，不误删用户原有的条目。
    let should_remove_path = match saved_options {
        Some((_, path_added)) => path_added,
        None => true,
    };
    if should_remove_path {
        if let Err(error) = update_path_at(
            HKEY_LOCAL_MACHINE,
            SYSTEM_ENVIRONMENT_KEY,
            &bin_dir,
            false,
            true,
        ) {
            errors.push(error);
        }
    }
    for (root, path) in [
        (HKEY_LOCAL_MACHINE, SETTINGS_KEY),
        (HKEY_CURRENT_USER, "Software\\PictureX\\Installer"),
    ] {
        let subkey = wide(path);
        let status = unsafe { RegDeleteTreeW(root, PCWSTR(subkey.as_ptr())) };
        if status != ERROR_SUCCESS && status != ERROR_FILE_NOT_FOUND {
            errors.push(format!("清理安装设置 {path} 失败（错误码 {}）", status.0));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("；"))
    }
}

/** 测试专用的 HKCU 临时注册表根路径。 */
#[cfg(test)]
fn test_root(name: &str) -> String {
    format!("Software\\PictureXSetupTest-{}-{name}", std::process::id())
}

#[cfg(test)]
fn remove_test_root(root: &str) {
    let subkey = wide(root);
    unsafe {
        let _ = RegDeleteTreeW(
            windows::Win32::System::Registry::HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Registry::HKEY_CURRENT_USER;

    #[test]
    fn adds_and_deduplicates_path_entries() {
        let dir = "C:\\Program Files\\PictureX\\bin";
        assert_eq!(add_path_entry("", dir).as_deref(), Some(dir));
        assert_eq!(
            add_path_entry("C:\\Windows\\system32", dir).as_deref(),
            Some("C:\\Windows\\system32;C:\\Program Files\\PictureX\\bin")
        );
        assert_eq!(
            add_path_entry("C:\\Windows\\system32;", dir).as_deref(),
            Some("C:\\Windows\\system32;C:\\Program Files\\PictureX\\bin")
        );
        assert!(add_path_entry(dir, dir).is_none());
        assert!(add_path_entry("c:\\program files\\picturex\\BIN\\", dir).is_none());
        assert!(add_path_entry(&format!("\"{dir}\";C:\\Tools"), dir).is_none());
        assert!(add_path_entry("C:\\PictureX2\\bin", dir).is_some());
    }

    #[test]
    fn removes_all_matching_entries_and_keeps_others() {
        let dir = "C:\\Program Files\\PictureX\\bin";
        assert_eq!(
            remove_path_entry(&format!("C:\\Tools;{dir};C:\\Windows"), dir).as_deref(),
            Some("C:\\Tools;C:\\Windows")
        );
        assert_eq!(
            remove_path_entry(&format!("{dir};C:\\Tools;{dir}"), dir).as_deref(),
            Some("C:\\Tools")
        );
        assert_eq!(remove_path_entry(dir, dir).as_deref(), Some(""));
        assert_eq!(
            remove_path_entry("C:\\Tools;C:\\Windows", dir),
            None
        );
    }

    #[test]
    fn updates_path_preserving_raw_variables_and_value_kind() {
        let root_path = test_root("path");
        let classes = format!("{root_path}\\Environment");
        let key = create_key(HKEY_CURRENT_USER, &classes).unwrap();
        set_string(&key, "Path", "%SystemRoot%\\system32;C:\\Tools", REG_EXPAND_SZ).unwrap();
        drop(key);
        let dir = "C:\\Program Files\\PictureX\\bin";
        update_path_at(HKEY_CURRENT_USER, &classes, dir, true, false).unwrap();
        let key = open_key(HKEY_CURRENT_USER, &classes, KEY_READ).unwrap().unwrap();
        let (value, kind) = read_string(&key, "Path").unwrap().unwrap();
        assert_eq!(kind, REG_EXPAND_SZ);
        assert_eq!(value, format!("%SystemRoot%\\system32;C:\\Tools;{dir}"));
        drop(key);
        // 重复添加不改写。
        assert!(!update_path_at(HKEY_CURRENT_USER, &classes, dir, true, false).unwrap());
        let key = open_key(HKEY_CURRENT_USER, &classes, KEY_READ).unwrap().unwrap();
        assert_eq!(read_string(&key, "Path").unwrap().unwrap().0, value);
        drop(key);
        update_path_at(HKEY_CURRENT_USER, &classes, dir, false, false).unwrap();
        let key = open_key(HKEY_CURRENT_USER, &classes, KEY_READ).unwrap().unwrap();
        let (value, kind) = read_string(&key, "Path").unwrap().unwrap();
        assert_eq!(kind, REG_EXPAND_SZ);
        assert_eq!(value, "%SystemRoot%\\system32;C:\\Tools");
        drop(key);
        remove_test_root(&root_path);
    }

    #[test]
    fn cleans_up_legacy_thumbnail_handlers() {
        let root_path = test_root("legacy");
        let classes = format!("{root_path}\\Classes");
        let legacy = format!("{{{LEGACY_PROVIDER_CLSID_TEXT}}}");
        let previous = "{9DBD2C50-62AD-11D0-B806-00C04FD706EC}";
        // 旧组件：.mp4 记录过原处理器，.jpg 原本没有处理器。
        let mp4_handler = format!(
            "{classes}\\.mp4\\ShellEx\\{LEGACY_THUMBNAIL_HANDLER_GUID}"
        );
        let key = create_key(HKEY_CURRENT_USER, &mp4_handler).unwrap();
        set_string(&key, "", &legacy, REG_SZ).unwrap();
        drop(key);
        let jpg_handler = format!(
            "{classes}\\.jpg\\ShellEx\\{LEGACY_THUMBNAIL_HANDLER_GUID}"
        );
        let key = create_key(HKEY_CURRENT_USER, &jpg_handler).unwrap();
        set_string(&key, "", &legacy, REG_SZ).unwrap();
        drop(key);
        let key = create_key(
            HKEY_CURRENT_USER,
            &format!("{classes}\\CLSID\\{legacy}\\PreviousHandlers"),
        )
        .unwrap();
        set_string(&key, ".mp4", previous, REG_SZ).unwrap();
        drop(key);
        // 其它程序注册的处理器不应被改动。
        let other = format!("{classes}\\.mkv\\ShellEx\\{LEGACY_THUMBNAIL_HANDLER_GUID}");
        let key = create_key(HKEY_CURRENT_USER, &other).unwrap();
        set_string(&key, "", "{11111111-2222-3333-4444-555555555555}", REG_SZ).unwrap();
        drop(key);
        cleanup_legacy_handlers_at(HKEY_CURRENT_USER, &classes).unwrap();
        let key = open_key(HKEY_CURRENT_USER, &mp4_handler, KEY_READ).unwrap().unwrap();
        assert_eq!(read_string(&key, "").unwrap().unwrap().0, previous);
        assert!(open_key(HKEY_CURRENT_USER, &jpg_handler, KEY_READ).unwrap().is_none());
        let key = open_key(HKEY_CURRENT_USER, &other, KEY_READ).unwrap().unwrap();
        assert_eq!(
            read_string(&key, "").unwrap().unwrap().0,
            "{11111111-2222-3333-4444-555555555555}"
        );
        assert!(open_key(
            HKEY_CURRENT_USER,
            &format!("{classes}\\CLSID\\{legacy}"),
            KEY_READ
        )
        .unwrap()
        .is_none());
        remove_test_root(&root_path);
    }

    #[test]
    fn associations_are_optional_and_restored() {
        let root_path = test_root("assoc");
        let classes = format!("{root_path}\\Classes");
        let previous = format!("{root_path}\\Installer\\PreviousDefaults");
        let options_key = format!("{root_path}\\Installer\\Options");
        let file_exts = format!("{root_path}\\FileExts");
        let backup = format!("{root_path}\\Installer\\UserChoiceBackup");
        let executable = "C:\\Program Files\\PictureX\\picturex.exe";
        let image_icon = "C:\\Program Files\\PictureX\\resources\\thumbnail\\fallback.ico";
        let video_icon = "C:\\Program Files\\PictureX\\resources\\thumbnail\\video.ico";
        // 原默认程序：jpg 指向 jpegfile、mp4 指向 WMP，且两者都有 UserChoice。
        for (path, value) in [
            (format!("{classes}\\.jpg"), "jpegfile"),
            (format!("{classes}\\.png"), "pngfile"),
            (format!("{classes}\\.mp4"), "WMP11.AssocFile.MP4"),
        ] {
            let key = create_key(HKEY_CURRENT_USER, &path).unwrap();
            set_string(&key, "", value, REG_SZ).unwrap();
        }
        for (extension, prog_id, hash) in [
            ("jpg", "AppXPhotos", "hash-photo="),
            ("mp4", "AppXVideos", "hash-video="),
        ] {
            let key = create_key(
                HKEY_CURRENT_USER,
                &format!("{file_exts}\\.{extension}\\UserChoice"),
            )
            .unwrap();
            set_string(&key, "ProgId", prog_id, REG_SZ).unwrap();
            set_string(&key, "Hash", hash, REG_SZ).unwrap();
        }
        register_file_classes_at(
            HKEY_CURRENT_USER,
            &classes,
            executable,
            image_icon,
            video_icon,
        )
        .unwrap();
        let prog = open_key(HKEY_CURRENT_USER, &format!("{classes}\\{IMAGE_PROGID}"), KEY_READ)
            .unwrap()
            .unwrap();
        // ProgID 默认值为空，类型列由系统回退到本地化的「<扩展名> 文件」。
        assert_eq!(read_string(&prog, "").unwrap().unwrap().0, "");
        let icon = open_key(
            HKEY_CURRENT_USER,
            &format!("{classes}\\{IMAGE_PROGID}\\DefaultIcon"),
            KEY_READ,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            read_string(&icon, "").unwrap().unwrap().0,
            format!("{image_icon},0")
        );
        let command = open_key(
            HKEY_CURRENT_USER,
            &format!("{classes}\\{IMAGE_PROGID}\\shell\\open\\command"),
            KEY_READ,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            read_string(&command, "").unwrap().unwrap().0,
            format!("\"{executable}\" \"%1\"")
        );
        let open_with = open_key(
            HKEY_CURRENT_USER,
            &format!("{classes}\\.jpg\\OpenWithProgids"),
            KEY_READ,
        )
        .unwrap()
        .unwrap();
        assert!(has_value(&open_with, IMAGE_PROGID));

        // 类型关联始终登记：图片/视频的 .ext 默认 ProgID 都指向 PictureX。
        ensure_type_associations_at(
            HKEY_CURRENT_USER,
            &classes,
            &previous,
            IMAGE_EXTENSIONS,
            IMAGE_PROGID,
        )
        .unwrap();
        ensure_type_associations_at(
            HKEY_CURRENT_USER,
            &classes,
            &previous,
            VIDEO_EXTENSIONS,
            VIDEO_PROGID,
        )
        .unwrap();
        // 只开启图片默认程序：移除图片的 UserChoice，视频的 UserChoice 保持原样。
        apply_user_choice_at(
            HKEY_CURRENT_USER,
            &file_exts,
            &backup,
            IMAGE_EXTENSIONS,
            IMAGE_PROGID,
            true,
            false,
        )
        .unwrap();
        assert_eq!(
            read_extension_default(HKEY_CURRENT_USER, &classes, "jpg")
                .unwrap()
                .as_deref(),
            Some(IMAGE_PROGID)
        );
        assert_eq!(
            read_extension_default(HKEY_CURRENT_USER, &classes, "png")
                .unwrap()
                .as_deref(),
            Some(IMAGE_PROGID)
        );
        assert_eq!(
            read_previous_default(HKEY_CURRENT_USER, &previous, "jpg")
                .unwrap()
                .as_deref(),
            Some("jpegfile")
        );
        assert!(read_previous_default(HKEY_CURRENT_USER, &previous, "jpeg")
            .unwrap()
            .is_none());
        assert!(open_key(
            HKEY_CURRENT_USER,
            &format!("{file_exts}\\.jpg\\UserChoice"),
            KEY_READ
        )
        .unwrap()
        .is_none());
        let saved_choice = open_key(
            HKEY_CURRENT_USER,
            &format!("{backup}\\.jpg"),
            KEY_READ,
        )
        .unwrap()
        .unwrap();
        assert_eq!(read_string(&saved_choice, "ProgId").unwrap().unwrap().0, "AppXPhotos");
        assert_eq!(read_string(&saved_choice, "Hash").unwrap().unwrap().0, "hash-photo=");
        assert_eq!(
            read_extension_default(HKEY_CURRENT_USER, &classes, "mp4")
                .unwrap()
                .as_deref(),
            Some(VIDEO_PROGID)
        );
        assert_eq!(
            read_previous_default(HKEY_CURRENT_USER, &previous, "mp4")
                .unwrap()
                .as_deref(),
            Some("WMP11.AssocFile.MP4")
        );
        assert!(open_key(
            HKEY_CURRENT_USER,
            &format!("{file_exts}\\.mp4\\UserChoice"),
            KEY_READ
        )
        .unwrap()
        .is_some());
        // 重复开启不覆盖首次备份。
        apply_user_choice_at(
            HKEY_CURRENT_USER,
            &file_exts,
            &backup,
            IMAGE_EXTENSIONS,
            IMAGE_PROGID,
            true,
            false,
        )
        .unwrap();
        let saved_choice = open_key(
            HKEY_CURRENT_USER,
            &format!("{backup}\\.jpg"),
            KEY_READ,
        )
        .unwrap()
        .unwrap();
        assert_eq!(read_string(&saved_choice, "ProgId").unwrap().unwrap().0, "AppXPhotos");

        // 再开启视频默认。
        apply_user_choice_at(
            HKEY_CURRENT_USER,
            &file_exts,
            &backup,
            VIDEO_EXTENSIONS,
            VIDEO_PROGID,
            true,
            false,
        )
        .unwrap();
        assert!(open_key(
            HKEY_CURRENT_USER,
            &format!("{file_exts}\\.mp4\\UserChoice"),
            KEY_READ
        )
        .unwrap()
        .is_none());

        // 仅关闭图片默认程序：恢复图片的 UserChoice，类型关联与视频默认不变。
        apply_user_choice_at(
            HKEY_CURRENT_USER,
            &file_exts,
            &backup,
            IMAGE_EXTENSIONS,
            IMAGE_PROGID,
            false,
            true,
        )
        .unwrap();
        assert_eq!(
            read_extension_default(HKEY_CURRENT_USER, &classes, "jpg")
                .unwrap()
                .as_deref(),
            Some(IMAGE_PROGID)
        );
        assert_eq!(
            read_previous_default(HKEY_CURRENT_USER, &previous, "jpg")
                .unwrap()
                .as_deref(),
            Some("jpegfile")
        );
        let restored_choice = open_key(
            HKEY_CURRENT_USER,
            &format!("{file_exts}\\.jpg\\UserChoice"),
            KEY_READ,
        )
        .unwrap()
        .unwrap();
        assert_eq!(read_string(&restored_choice, "ProgId").unwrap().unwrap().0, "AppXPhotos");
        assert_eq!(read_string(&restored_choice, "Hash").unwrap().unwrap().0, "hash-photo=");
        assert!(open_key(HKEY_CURRENT_USER, &format!("{backup}\\.jpg"), KEY_READ)
            .unwrap()
            .is_none());
        assert_eq!(
            read_extension_default(HKEY_CURRENT_USER, &classes, "mp4")
                .unwrap()
                .as_deref(),
            Some(VIDEO_PROGID)
        );

        // 卸载：恢复各扩展名原默认与 UserChoice，ProgID 与 OpenWith 条目移除。
        unregister_file_classes_at(
            HKEY_CURRENT_USER,
            &classes,
            HKEY_CURRENT_USER,
            &file_exts,
            &backup,
            &previous,
        )
        .unwrap();
        assert_eq!(
            read_extension_default(HKEY_CURRENT_USER, &classes, "jpg")
                .unwrap()
                .as_deref(),
            Some("jpegfile")
        );
        assert_eq!(
            read_extension_default(HKEY_CURRENT_USER, &classes, "png")
                .unwrap()
                .as_deref(),
            Some("pngfile")
        );
        assert_eq!(
            read_extension_default(HKEY_CURRENT_USER, &classes, "mp4")
                .unwrap()
                .as_deref(),
            Some("WMP11.AssocFile.MP4")
        );
        let restored_video = open_key(
            HKEY_CURRENT_USER,
            &format!("{file_exts}\\.mp4\\UserChoice"),
            KEY_READ,
        )
        .unwrap()
        .unwrap();
        assert_eq!(read_string(&restored_video, "ProgId").unwrap().unwrap().0, "AppXVideos");
        assert!(open_key(
            HKEY_CURRENT_USER,
            &format!("{classes}\\{IMAGE_PROGID}"),
            KEY_READ
        )
        .unwrap()
        .is_none());
        assert!(open_key(
            HKEY_CURRENT_USER,
            &format!("{classes}\\{VIDEO_PROGID}"),
            KEY_READ
        )
        .unwrap()
        .is_none());
        let open_with = open_key(
            HKEY_CURRENT_USER,
            &format!("{classes}\\.jpg\\OpenWithProgids"),
            KEY_READ,
        )
        .unwrap()
        .unwrap();
        assert!(!has_value(&open_with, IMAGE_PROGID));

        // 安装选项持久化与 PATH 追加标记。
        let options = InstallOptions {
            image_default: true,
            video_default: false,
            add_path: true,
        };
        write_install_options(HKEY_CURRENT_USER, &options_key, options, true).unwrap();
        assert_eq!(
            read_install_options(HKEY_CURRENT_USER, &options_key).unwrap(),
            Some((options, true))
        );
        remove_test_root(&root_path);
    }
}
