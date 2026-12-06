use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

pub const TRAY_ID: &str = "pulso-tray";
pub const TRAY_MENU_OPEN_ROOM: &str = "open_room";
pub const TRAY_MENU_SHOW_PANEL: &str = "show_panel";
pub const TRAY_MENU_QUIT_AND_PURGE: &str = "quit_and_purge";
pub const TRAY_ICON_AS_TEMPLATE: bool = cfg!(target_os = "macos");

pub fn tray_icon() -> tauri::image::Image<'static> {
    #[cfg(target_os = "macos")]
    {
        tauri::include_image!("icons/tray-template.png")
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri::include_image!("icons/tray-color.png")
    }
}

pub fn setup_tray<FOpen, FQuit>(
    app: &AppHandle,
    product_name: &str,
    on_open_room: FOpen,
    on_quit_and_purge: FQuit,
) -> tauri::Result<()>
where
    FOpen: Fn(&AppHandle) + Send + Sync + 'static,
    FQuit: Fn(&AppHandle) + Send + Sync + 'static,
{
    let open_item = MenuItemBuilder::with_id(TRAY_MENU_OPEN_ROOM, "Abrir Sala no navegador")
        .build(app)?;
    let show_item = MenuItemBuilder::with_id(TRAY_MENU_SHOW_PANEL, "Mostrar painel")
        .build(app)?;
    let quit_item = MenuItemBuilder::with_id(TRAY_MENU_QUIT_AND_PURGE, "Encerrar e purgar rastro")
        .build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[&open_item, &show_item, &quit_item])
        .build()?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(product_name)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .icon(tray_icon())
        .on_menu_event(move |app, event| match event.id().as_ref() {
            TRAY_MENU_OPEN_ROOM => on_open_room(app),
            TRAY_MENU_SHOW_PANEL => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            TRAY_MENU_QUIT_AND_PURGE => on_quit_and_purge(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        });

    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_as_template(true);
    }

    builder.build(app)?;
    Ok(())
}

pub fn notify_minimized_to_tray(app: &AppHandle) {
    let _ = app.emit(
        "pulso://lifecycle-event",
        serde_json::json!({ "event": "window_minimized_to_tray" }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_icon_has_expected_dimensions_silhouette_and_color() {
        let icon = tray_icon();
        assert_eq!(icon.width(), 44);
        assert_eq!(icon.height(), 44);

        let rgba = icon.rgba();
        assert_eq!(rgba.len(), 44 * 44 * 4);
        // Top-left corner must be transparent
        assert_eq!(rgba[3], 0);

        let mut visible_pixels = 0usize;
        let mut opaque_pixels = 0usize;
        for px in rgba.chunks_exact(4) {
            let (r, g, b, a) = (px[0], px[1], px[2], px[3]);
            if a > 0 {
                visible_pixels += 1;
                if a == 255 {
                    opaque_pixels += 1;
                }
                #[cfg(target_os = "macos")]
                assert_eq!([r, g, b], [0, 0, 0]);
                #[cfg(not(target_os = "macos"))]
                assert_eq!([r, g, b], [0, 168, 132]);
            }
        }

        assert!(visible_pixels > 40);
        assert!(opaque_pixels > 40);
    }

    #[test]
    fn tray_icon_template_flag_matches_target_os() {
        #[cfg(target_os = "macos")]
        assert!(TRAY_ICON_AS_TEMPLATE);
        #[cfg(not(target_os = "macos"))]
        assert!(!TRAY_ICON_AS_TEMPLATE);
    }
}
