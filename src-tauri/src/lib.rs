mod ask;
mod commands;
mod editor;
mod result_export;
mod db;
mod history;
mod model;
mod profiles;
mod state;

use state::DbState;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(DbState::default())
        .manage(result_export::Pending::default())
        .setup(|app| {
            app.manage(history::open_app(app.handle())?);
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.with_webview(|webview| {
                    #[cfg(target_os = "linux")]
                    {
                        use webkit2gtk::WebViewExt;
                        // Returning true suppresses WebKit's Back/Reload/Stop menu.
                        webview.inner().connect_context_menu(|_, _, _, _| true);
                    }
                    #[cfg(not(target_os = "linux"))]
                    {
                        let _ = webview;
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::connect,
            commands::test_connection,
            commands::disconnect,
            commands::list_databases,
            commands::list_objects,
            commands::list_columns,
            commands::list_all_columns,
            commands::create_database,
            commands::rename_object,
            commands::script_routine,
            commands::generate_script,
            commands::full_backup,
            commands::write_text_file,
            commands::read_text_file,
            commands::write_binary_file,
            result_export::export_chunk,
            commands::begin_manual,
            commands::finish_manual,
            commands::monitor_snapshot,
            commands::execute_sql,
            editor::editor_metadata,
            editor::query_plan,
            commands::cancel_sql,
            commands::rollback_history,
            commands::parse_sql,
            commands::load_profiles,
            commands::save_profile,
            commands::delete_profile,
            commands::organize_profiles,
            commands::history_result_policy,
            commands::favorite_history,
            commands::list_history,
            commands::get_history,
            commands::history_deletion_counts,
            commands::delete_history,
            commands::clear_history,
            commands::list_events,
            commands::log_event,
            commands::masking_columns,
            commands::load_settings,
            commands::save_settings,
            commands::ask_sql
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
