//! Job Object do Windows com `KILL_ON_JOB_CLOSE`: quando o handle fecha (por
//! `Drop` ou porque o app morreu), o Windows encerra o sidecar e toda a árvore
//! de processos dele. Nada fica órfão, nem se o app cair.

use std::ffi::c_void;
use std::io;
use std::os::windows::io::AsRawHandle;
use std::process::Child;

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

pub struct Job(HANDLE);

// O handle é só um número do kernel; as chamadas usadas aqui são seguras entre threads.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    pub fn new() -> io::Result<Self> {
        // SAFETY: chamadas Win32 com ponteiros válidos; o handle é fechado no `Drop`.
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = Job(handle);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(job)
        }
    }

    /// Põe o processo (e os filhos que ele criar depois) no job.
    pub fn assign(&self, child: &Child) -> io::Result<()> {
        // SAFETY: o handle do `Child` é válido enquanto o `Child` existe.
        let ok = unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as HANDLE) };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Encerra na hora todos os processos do job.
    pub fn terminate(&self) {
        // SAFETY: handle válido até o `Drop`.
        unsafe {
            TerminateJobObject(self.0, 1);
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: fecha o handle uma única vez. Com KILL_ON_JOB_CLOSE, isso encerra a árvore.
        unsafe {
            CloseHandle(self.0);
        }
    }
}
