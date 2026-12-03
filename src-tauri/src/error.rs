use serde::{Serialize, Serializer};

/// Errors returned to the frontend as `{ kind, message }`. `kind` is stable.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("Another task is running. Wait for it to finish.")]
    Busy,
    #[error("That operation is no longer the newest one. Refresh the history.")]
    Stale,
    #[error("A background task failed: {0}")]
    Task(String),
}

impl AppError {
    fn kind(&self) -> &'static str {
        match self {
            AppError::Busy => "Busy",
            AppError::Stale => "Stale",
            AppError::Task(_) => "Task",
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
