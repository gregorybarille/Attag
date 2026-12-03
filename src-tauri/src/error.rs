use serde::{Serialize, Serializer};

/// Errors returned to the frontend as `{ kind, message }`. `kind` is stable.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("Another task is running. Wait for it to finish.")]
    Busy,
    #[error("That operation is no longer the newest one. Refresh the history.")]
    Stale,
    #[error("The rename has conflicts or an invalid rule. Check the preview.")]
    Conflicts,
    #[error(
        "The new names changed since the preview (for example a file appeared). Check the new preview."
    )]
    PreviewOutdated,
    #[error("A background task failed: {0}")]
    Task(String),
    #[error("The settings could not be saved: {0}")]
    Settings(String),
}

impl AppError {
    fn kind(&self) -> &'static str {
        match self {
            AppError::Busy => "Busy",
            AppError::Stale => "Stale",
            AppError::Conflicts => "Conflicts",
            AppError::PreviewOutdated => "PreviewOutdated",
            AppError::Task(_) => "Task",
            AppError::Settings(_) => "Settings",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = s.serialize_struct("AppError", 2)?;
        st.serialize_field("kind", self.kind())?;
        st.serialize_field("message", &self.to_string())?;
        st.end()
    }
}
