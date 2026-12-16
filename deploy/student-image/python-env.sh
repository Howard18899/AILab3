# Debian login shells replace PATH after Docker applies ENV. Restore the
# classroom Python environment without duplicating it in nested shells.
case ":${PATH}:" in
  *:/opt/python/bin:*) ;;
  *) export PATH="/opt/python/bin:${PATH}" ;;
esac

export VIRTUAL_ENV=/opt/python
export PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
export UV_DEFAULT_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple
